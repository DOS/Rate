import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { NextRequest } from 'next/server';
import type { ReviewItem } from '@/lib/rate-domain-core';
import { isFilteredOutReview } from '@/lib/review-display';
import {
  handleAdminReviewsGet,
  handleAdminReviewsPatch,
} from '../admin-reviews-handler';
import {
  COMMUNITY_MODERATION_AUTO_VERSION,
  COMMUNITY_MODERATION_DETECTOR,
  REJECTED_AUTHOR_PENDING_REASON,
  autoModerateCommunityReview,
  evaluateCommunityReviewAutoModeration,
} from '../community-review-moderation';
import type { PlacePhotosAdminClient } from '../place-photos';

function makeReview(overrides?: Partial<ReviewItem>): ReviewItem {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    author_name: 'Minh Quan',
    rating_star: 4,
    rating_exact: 4,
    comment:
      'Dung duoc 2 tuan, pin ben, man hinh sang dep, loa nghe ro va khong bi nong may khi xem video.',
    variation: '256GB Black',
    created_at: '2026-12-23T00:00:00.000Z',
    is_verified_buyer: false,
    reviewer_type: 'user',
    upvotes: 0,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 0,
    criteria_ratings: { battery: 4, screen: 4.5 },
    verdict: 'unanalyzed',
    flag_category: 'authentic',
    include_in_rating: false,
    reason: null,
    signals: null,
    fake_probability: 0,
    ...overrides,
  };
}

function makeMockAdminClient(options: {
  flagRow?: {
    generation: number;
    input_hash: string;
    verdict: string;
    flag_category?: string | null;
    include_in_rating: boolean;
    reason?: string | null;
  } | null;
  flagError?: { code: string; message: string } | null;
  storedReview?: {
    author_name: string;
    rating_star: number;
    rating_exact: number | null;
    comment: string | null;
    verdict: string | null;
    variation: string | null;
  } | null;
  storedPoints?: Array<{
    criterion_key: string | null;
    kind: 'pro' | 'con';
    body: string;
  }>;
  deletedSubmissions?: Array<{ review_id: string }>;
  deletedSubmissionsError?: { code: string; message: string } | null;
  onDeletedSubmissionsCutoff?: (col: string, cutoffIso: string) => void;
  moderationRejections?: Array<{ id: string }>;
  moderationRejectionsError?: { code: string; message: string } | null;
  moderationRejectionsHandler?: (attempt: number) => Promise<{
    data: Array<{ id: string }> | null;
    error: { code?: string; message: string } | null;
  }>;
  onModerationRejectionsOr?: (filterExpr: string) => void;
  masterRow?: { slug?: string; item_id: string | null } | null;
  rpcData?: unknown;
  rpcError?: { code: string; message: string } | null;
  onRpc?: (fn: string, args: Record<string, unknown>) => void;
}): PlacePhotosAdminClient {
  let moderationRejectionsCalls = 0;
  const rateSchema = {
    from(table: string) {
      if (table === 'review_flags') {
        return {
          select() {
            return {
              eq() {
                return {
                  async maybeSingle() {
                    return {
                      data: options.flagRow ?? null,
                      error: options.flagError ?? null,
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'reviews') {
        const defaultStored = {
          author_name: 'Minh Quan',
          rating_star: 4,
          rating_exact: 4,
          comment:
            'Dung duoc 2 tuan, pin ben, man hinh sang dep, loa nghe ro va khong bi nong may khi xem video.',
          verdict: null,
          variation: '256GB Black',
        };
        return {
          select() {
            return {
              eq() {
                return {
                  async maybeSingle() {
                    return {
                      data:
                        options.storedReview === undefined
                          ? defaultStored
                          : options.storedReview,
                      error: null,
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'review_moderation_rejections') {
        return {
          select() {
            return {
              in() {
                return {
                  is() {
                    return {
                      or(filterExpr: string) {
                        options.onModerationRejectionsOr?.(filterExpr);
                        return {
                          limit() {
                            moderationRejectionsCalls += 1;
                            if (options.moderationRejectionsHandler) {
                              return options.moderationRejectionsHandler(
                                moderationRejectionsCalls
                              );
                            }
                            return Promise.resolve({
                              data: options.moderationRejections ?? [],
                              error: options.moderationRejectionsError ?? null,
                            });
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'review_deleted_submissions') {
        return {
          select() {
            return {
              eq() {
                return {
                  gt(col: string, cutoffIso: string) {
                    options.onDeletedSubmissionsCutoff?.(col, cutoffIso);
                    return {
                      limit() {
                        return Promise.resolve({
                          data: options.deletedSubmissions ?? [],
                          error: options.deletedSubmissionsError ?? null,
                        });
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'review_points') {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return Promise.resolve({
                      data: options.storedPoints ?? [],
                      error: null,
                    });
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            eq() {
              return {
                async maybeSingle() {
                  return {
                    data:
                      options.masterRow === undefined
                        ? { slug: 'test-product', item_id: null }
                        : options.masterRow,
                    error: null,
                  };
                },
              };
            },
          };
        },
      };
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      options.onRpc?.(fn, args);
      return {
        data: options.rpcData ?? null,
        error: options.rpcError ?? null,
      };
    },
  };

  return {
    schema(name: string) {
      assert.equal(name, 'rate');
      return rateSchema;
    },
  } as unknown as PlacePhotosAdminClient;
}

describe('community-review-moderation', () => {
  test('auto-approves a clean community review', () => {
    const decision = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      dbFlagCategory: null,
      dbReason: null,
      review: makeReview(),
    });

    assert.equal(decision.decision, 'approve');
    assert.equal(decision.verdict, 'authentic');
    assert.equal(decision.flagCategory, null);
    assert.equal(decision.updateFlagRow, true);
  });

  test('queues review already flagged by DB community guard', () => {
    const decision = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'suspicious',
      dbFlagCategory: 'low_value_coin_spam',
      dbReason: 'DB guard flagged coin spam',
      review: makeReview(),
    });

    assert.equal(decision.decision, 'queue');
    assert.equal(decision.verdict, 'suspicious');
    assert.equal(decision.flagCategory, 'low_value_coin_spam');
    assert.equal(decision.updateFlagRow, false);
  });

  test('queues review containing external URL or Zalo redirect', () => {
    const decision = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({
        comment:
          'San pham tot lam, mua gia re hon thi vao https://example.com/promo hoac inbox zalo 0912345678.',
      }),
    });

    assert.equal(decision.decision, 'queue');
    assert.equal(decision.verdict, 'suspicious');
    assert.equal(decision.flagCategory, 'seeding_fake');
    assert.equal(decision.updateFlagRow, true);
  });

  test('queues review containing coin-spam boilerplate', () => {
    const decision = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({
        comment:
          'Hinh anh chi mang tinh chat nhan xu, chua dung nhung cho 5 sao.',
      }),
    });

    assert.equal(decision.decision, 'queue');
    assert.equal(decision.verdict, 'suspicious');
    assert.equal(decision.flagCategory, 'low_value_coin_spam');
    assert.equal(decision.updateFlagRow, true);
  });

  test('queues review containing profanity or repetitive gibberish', () => {
    const profane = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({
        comment: 'San pham nhu shit, vcl dung duoc 1 ngay la hong ngay.',
      }),
    });
    assert.equal(profane.decision, 'queue');
    assert.equal(profane.verdict, 'suspicious');

    const gibberish = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({
        comment: 'aaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbb',
      }),
    });
    assert.equal(gibberish.decision, 'queue');
    assert.equal(gibberish.verdict, 'suspicious');
    assert.equal(gibberish.flagCategory, 'low_value_coin_spam');
  });

  test('commits authentic verdict and revalidates cache on clean pass', async () => {
    let capturedFn = '';
    let capturedArgs: Record<string, unknown> | null = null;
    const flushedTags: string[] = [];

    const masterId = '22222222-2222-4222-8222-222222222222';
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 1,
        input_hash: 'hash-clean-1',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      rpcData: [
        {
          applied: true,
          review_id: '11111111-1111-4111-8111-111111111111',
          master_product_id: masterId,
          item_id: null,
          verdict: 'authentic',
          flag_category: null,
          include_in_rating: true,
          reason: null,
          helpfulness_weight: 1.0,
        },
      ],
      onRpc(fn, args) {
        capturedFn = fn;
        capturedArgs = args;
      },
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-clean-1',
        masterProductId: masterId,
        dbFlagVerdict: 'unanalyzed',
      },
      {
        adminClient,
        revalidate: (tag) => {
          flushedTags.push(tag);
        },
      }
    );

    assert.equal(capturedFn, 'commit_community_review_verdict');
    assert.ok(capturedArgs);
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_verdict,
      'authentic'
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_include_in_rating,
      true
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_flag_category,
      null
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_detector,
      COMMUNITY_MODERATION_DETECTOR
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_detector_version,
      COMMUNITY_MODERATION_AUTO_VERSION
    );
    assert.deepEqual((capturedArgs as Record<string, unknown>).p_signals, {});

    assert.equal(result.decision, 'approve');
    assert.equal(result.applied, true);
    assert.equal(result.revalidated, true);
    assert.equal(result.review.verdict, 'authentic');
    assert.equal(result.review.include_in_rating, true);
    assert.equal(result.review.helpfulness_weight, 1);
    assert.ok(flushedTags.length > 0);
  });

  test('fails open when service_role admin client or RPC is unavailable', async () => {
    const noClientResult = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-fail-open-1',
        dbFlagVerdict: 'unanalyzed',
      },
      { adminClient: null }
    );
    assert.equal(noClientResult.decision, 'skipped');
    assert.equal(noClientResult.applied, false);
    assert.equal(noClientResult.review.include_in_rating, false);
    assert.equal(noClientResult.review.verdict, 'unanalyzed');

    const missingRpcClient = makeMockAdminClient({
      flagRow: {
        generation: 2,
        input_hash: 'hash-edit-2',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      rpcError: {
        code: 'PGRST202',
        message:
          'Could not find the function rate.commit_community_review_verdict',
      },
    });
    const missingRpcResult = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-fail-open-2',
        masterProductId: '22222222-2222-4222-8222-222222222222',
        dbFlagVerdict: 'unanalyzed',
      },
      { adminClient: missingRpcClient }
    );
    assert.equal(missingRpcResult.decision, 'skipped');
    assert.equal(missingRpcResult.applied, false);
    assert.equal(missingRpcResult.review.include_in_rating, false);
  });

  test('edit resetting to pending with suspicious text keeps review excluded', async () => {
    const flushedTags: string[] = [];
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 2,
        input_hash: 'hash-edited-spam',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      storedReview: {
        author_name: 'Minh Quan',
        rating_star: 4,
        rating_exact: 4,
        comment: 'Lien he ngay https://spam.example.com de nhan uu dai!',
        verdict: null,
        variation: '256GB Black',
      },
      rpcData: [
        {
          applied: true,
          review_id: '11111111-1111-4111-8111-111111111111',
          master_product_id: '22222222-2222-4222-8222-222222222222',
          item_id: null,
          verdict: 'suspicious',
          flag_category: 'seeding_fake',
          include_in_rating: false,
          reason:
            'Detected external URL or off-platform contact redirect; queued for manual review.',
          helpfulness_weight: 0,
        },
      ],
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview({
          comment: 'Lien he ngay https://spam.example.com de nhan uu dai!',
        }),
        userId: 'user-edit-spam',
        dbFlagVerdict: 'unanalyzed',
      },
      {
        adminClient,
        revalidate: (tag) => {
          flushedTags.push(tag);
        },
      }
    );

    assert.equal(result.decision, 'queue');
    assert.equal(result.applied, true);
    assert.equal(result.revalidated, false);
    assert.equal(result.review.include_in_rating, false);
    assert.equal(result.review.verdict, 'suspicious');
    assert.equal(result.review.flag_category, 'seeding_fake');
    assert.equal(result.review.helpfulness_weight, 0);
    assert.equal(flushedTags.length, 0);
  });

  test('queues review containing URL in variation field', () => {
    const decision = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({
        variation: '256GB - https://spam.example.com',
      }),
    });

    assert.equal(decision.decision, 'queue');
    assert.equal(decision.verdict, 'suspicious');
    assert.equal(decision.flagCategory, 'seeding_fake');
  });

  test('evaluates stored review_points snapshot when request omits criterionPoints', async () => {
    let capturedArgs: Record<string, unknown> | null = null;
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 2,
        input_hash: 'hash-preserved-points',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      storedReview: {
        author_name: 'Minh Quan',
        rating_star: 4,
        rating_exact: 4,
        comment: 'Dung on dinh, man hinh dep, pin du dung mot ngay.',
        verdict: 'Tot trong tam gia',
        variation: '256GB Black',
      },
      storedPoints: [
        {
          criterion_key: 'battery',
          kind: 'pro',
          body: 'Xem gia re tai www.spam-shop.example',
        },
      ],
      rpcData: [
        {
          applied: true,
          review_id: '11111111-1111-4111-8111-111111111111',
          master_product_id: '22222222-2222-4222-8222-222222222222',
          item_id: null,
          verdict: 'suspicious',
          flag_category: 'seeding_fake',
          include_in_rating: false,
          reason:
            'Detected external URL or off-platform contact redirect; queued for manual review.',
          helpfulness_weight: 0,
        },
      ],
      onRpc(_fn, args) {
        capturedArgs = args;
      },
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-preserved-points',
        dbFlagVerdict: 'unanalyzed',
      },
      { adminClient }
    );

    assert.ok(capturedArgs);
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_verdict,
      'suspicious'
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_include_in_rating,
      false
    );
    assert.equal(result.decision, 'queue');
    assert.equal(result.review.include_in_rating, false);
  });

  test('allowAutoApprove=false keeps clean edited review pending (cannot undo moderator rejection)', async () => {
    let rpcCalled = false;
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 3,
        input_hash: 'hash-edited-clean',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      onRpc() {
        rpcCalled = true;
      },
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-edited-clean',
        dbFlagVerdict: 'unanalyzed',
        allowAutoApprove: false,
      },
      { adminClient }
    );

    assert.equal(rpcCalled, false);
    assert.equal(result.decision, 'queue');
    assert.equal(result.applied, false);
    assert.equal(result.review.include_in_rating, false);
    assert.equal(result.review.verdict, 'unanalyzed');
  });

  test('queues review containing URL or profanity in author_name', () => {
    const withPhone = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({
        author_name: 'Zalo 0912345678',
      }),
    });
    assert.equal(withPhone.decision, 'queue');
    assert.equal(withPhone.verdict, 'suspicious');
    assert.equal(withPhone.flagCategory, 'seeding_fake');

    const withProfanity = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({
        author_name: 'dmm shop',
      }),
    });
    assert.equal(withProfanity.decision, 'queue');
    assert.equal(withProfanity.verdict, 'suspicious');
  });

  test('skips auto-moderation if stored review snapshot cannot be loaded', async () => {
    let rpcCalled = false;
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 1,
        input_hash: 'hash-missing-snapshot',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      storedReview: null,
      onRpc() {
        rpcCalled = true;
      },
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-missing-snapshot',
        dbFlagVerdict: 'unanalyzed',
      },
      { adminClient }
    );

    assert.equal(rpcCalled, false);
    assert.equal(result.decision, 'skipped');
    assert.equal(result.applied, false);
    assert.equal(result.review.include_in_rating, false);
  });

  test('queues resubmission when author has a recent deleted submission within 24h window', async () => {
    let rpcCalled = false;
    let capturedCol = '';
    let capturedCutoff = '';
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 1,
        input_hash: 'hash-resubmit',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      deletedSubmissions: [
        { review_id: '99999999-9999-4999-8999-999999999999' },
      ],
      onDeletedSubmissionsCutoff(col, cutoffIso) {
        capturedCol = col;
        capturedCutoff = cutoffIso;
      },
      onRpc() {
        rpcCalled = true;
      },
    });

    const beforeMs = Date.now();
    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-resubmit',
        masterProductId: '22222222-2222-4222-8222-222222222222',
        dbFlagVerdict: 'unanalyzed',
      },
      { adminClient }
    );

    assert.equal(capturedCol, 'submitted_at');
    const cutoffMs = Date.parse(capturedCutoff);
    assert.ok(Number.isFinite(cutoffMs));
    assert.ok(
      Math.abs(beforeMs - 24 * 60 * 60 * 1000 - cutoffMs) < 5_000,
      'cutoff should filter to the last 24 hours'
    );
    assert.equal(rpcCalled, false);
    assert.equal(result.decision, 'queue');
    assert.equal(result.applied, false);
    assert.equal(result.review.include_in_rating, false);
  });

  test('queues review when review_deleted_submissions ledger query errors (fail-closed)', async () => {
    let rpcCalled = false;
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 1,
        input_hash: 'hash-ledger-err',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      deletedSubmissionsError: {
        code: 'XX000',
        message: 'connection reset',
      },
      onRpc() {
        rpcCalled = true;
      },
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-ledger-err',
        masterProductId: '22222222-2222-4222-8222-222222222222',
        dbFlagVerdict: 'unanalyzed',
      },
      { adminClient }
    );

    assert.equal(rpcCalled, false);
    assert.equal(result.decision, 'queue');
    assert.equal(result.applied, false);
    assert.equal(result.review.include_in_rating, false);
  });

  test('queues review containing NFD-decomposed Vietnamese spam phrase', () => {
    const nfdText =
      'Hinh anh chi mang tinh chat nhận xu, liên hệ zalo ngay.'.normalize(
        'NFD'
      );
    const decision = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({ comment: nfdText }),
    });
    assert.equal(decision.decision, 'queue');
    assert.equal(decision.verdict, 'suspicious');
  });

  test('queues review containing bare domain, spaced VN phone number, or broker solicitation', () => {
    const bareDomain = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({
        comment: 'Xem them khuyen mai tai spam-shop.vn/khuyen-mai hom nay.',
      }),
    });
    assert.equal(bareDomain.decision, 'queue');
    assert.equal(bareDomain.flagCategory, 'seeding_fake');

    const spacedPhone = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({
        comment: 'Can tu van them thi goi 0912 345 678 nhe moi nguoi.',
      }),
    });
    assert.equal(spacedPhone.decision, 'queue');
    assert.equal(spacedPhone.flagCategory, 'seeding_fake');

    const brokerCopy = evaluateCommunityReviewAutoModeration({
      dbFlagVerdict: 'unanalyzed',
      review: makeReview({
        comment: 'Con can cat lo, giỏ hàng cđt, inbox lấy bảng giá ngay.',
      }),
    });
    assert.equal(brokerCopy.decision, 'queue');
    assert.equal(brokerCopy.flagCategory, 'seeding_fake');
  });

  test('allows platform default author names while still flagging domain author names', async () => {
    for (const defaultName of [
      'Người dùng Rate',
      'Rate User',
      'Người dùng Rate.vn',
      'Rate.vn User',
    ]) {
      const decision = evaluateCommunityReviewAutoModeration({
        dbFlagVerdict: 'unanalyzed',
        review: makeReview({ author_name: defaultName }),
      });
      assert.equal(
        decision.decision,
        'approve',
        `${defaultName} should approve`
      );
      assert.equal(decision.verdict, 'authentic');

      // Clean edit with default author name stays pending (unanalyzed), not flagged as seeding_fake.
      let rpcCalled = false;
      const adminClient = makeMockAdminClient({
        flagRow: {
          generation: 2,
          input_hash: 'hash-default-author-edit',
          verdict: 'unanalyzed',
          include_in_rating: false,
        },
        storedReview: {
          author_name: defaultName,
          rating_star: 4,
          rating_exact: 4,
          comment:
            'Dung duoc 2 tuan, pin ben, man hinh sang dep, loa nghe ro va khong bi nong may khi xem video.',
          verdict: null,
          variation: '256GB Black',
        },
        onRpc() {
          rpcCalled = true;
        },
      });
      const editResult = await autoModerateCommunityReview(
        {
          reviewId: '11111111-1111-4111-8111-111111111111',
          review: makeReview({ author_name: defaultName }),
          userId: 'user-default-edit',
          dbFlagVerdict: 'unanalyzed',
          allowAutoApprove: false,
        },
        { adminClient }
      );
      assert.equal(rpcCalled, false);
      assert.equal(editResult.decision, 'queue');
      assert.equal(editResult.review.verdict, 'unanalyzed');
    }

    for (const spamName of [
      'spam-shop.vn',
      'abc.shop',
      'my-shop.co',
      'spam-shop.site',
    ]) {
      const spamAuthor = evaluateCommunityReviewAutoModeration({
        dbFlagVerdict: 'unanalyzed',
        review: makeReview({ author_name: spamName }),
      });
      assert.equal(spamAuthor.decision, 'queue', `${spamName} should queue`);
      assert.equal(spamAuthor.verdict, 'suspicious');
      assert.equal(spamAuthor.flagCategory, 'seeding_fake');
    }
  });

  test('does not false-positive on missing spaces after periods while catching explicit URLs and word-TLD domains', () => {
    for (const cleanComment of [
      'Sản phẩm tốt.Shop giao nhanh, pin dùng cả ngày rất ổn định và màn hình sáng đẹp.',
      'May dung rat tot.con hang chinh hang, loa to ro va khong bi nong khi xem phim.',
      'Pin dung rat tot.shop giao nhanh, man hinh sang dep va loa nghe ro.',
      'Man hinh 120hz.co the choi game muot, pin 5000mah.co the dung ca ngay.',
      'Man hinh 120hz.shop giao nhanh, pin 5000mah.shop dong goi ky va dung rat on.',
      'May ho tro 5g.shop giao nhanh, chong nuoc ip68.shop dong goi ky, quay 1080p.shop tu van tot.',
    ]) {
      const decision = evaluateCommunityReviewAutoModeration({
        dbFlagVerdict: 'unanalyzed',
        review: makeReview({ comment: cleanComment }),
      });
      assert.equal(
        decision.decision,
        'approve',
        `Expected clean approval for: ${cleanComment}`
      );
    }

    for (const spamComment of [
      'Xem chi tiet tai https://spam-deals.example/promo nhe moi nguoi.',
      'Ghe www.abc.shop de mua gia re hon nhieu so voi gia niem yet.',
      'Lien he truc tiep qua zalo.me/123456789 de nhan ma giam gia.',
      'Mua nhanh tai abc.shop/deal hom nay giam sau 50 phan tram.',
      'Tham khao gia tot tai my-shop.store uy tin giao toan quoc.',
      'Xem bang gia tai spam-shop.vn co san hang giao ngay trong ngay.',
      'Dat hang tai shop.spam-deals.vn hoac dien form docs.google.com/forms/x ngay.',
      'San deal cuc soc tai m.abc.shop/deal giam gia hom nay.',
      'Xem mau moi tai dien-thoai-gia-re.shop va iphone-15-pro.store nhe.',
      'Mua tai -spamdeal.vn hoac -abc.com gia re hon nhieu.',
      'Xem hang tai điệnthoại.vn, quà-tặng.vn va điệnthoại.shop/deal hom nay.',
      'Dat hang tai my-shop.co, m.abc.shop hoac điện-thoại.shop ngay hom nay.',
    ]) {
      const decision = evaluateCommunityReviewAutoModeration({
        dbFlagVerdict: 'unanalyzed',
        review: makeReview({ comment: spamComment }),
      });
      assert.equal(
        decision.decision,
        'queue',
        `Expected queue for: ${spamComment}`
      );
      assert.equal(decision.flagCategory, 'seeding_fake');
    }
  });

  test('commits suspicious verdict on resubmission when durable rejection exists after >24h deletion', async () => {
    let capturedArgs: Record<string, unknown> | null = null;
    const masterId = '22222222-2222-4222-8222-222222222222';
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 1,
        input_hash: 'hash-durable-reject',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      deletedSubmissions: [],
      moderationRejections: [{ id: '88888888-8888-4888-8888-888888888888' }],
      rpcData: [
        {
          applied: true,
          review_id: '11111111-1111-4111-8111-111111111111',
          master_product_id: masterId,
          item_id: null,
          verdict: 'suspicious',
          flag_category: null,
          include_in_rating: false,
          reason: REJECTED_AUTHOR_PENDING_REASON,
          helpfulness_weight: 0,
        },
      ],
      onRpc(_fn, args) {
        capturedArgs = args;
      },
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-rejected-over-24h',
        masterProductId: masterId,
        dbFlagVerdict: 'unanalyzed',
      },
      { adminClient }
    );

    assert.ok(capturedArgs);
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_verdict,
      'suspicious'
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_include_in_rating,
      false
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_flag_category,
      null
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_reason,
      REJECTED_AUTHOR_PENDING_REASON
    );
    assert.equal(result.decision, 'queue');
    assert.equal(result.applied, true);
    assert.equal(result.revalidated, false);
    assert.equal(result.review.verdict, 'suspicious');
    assert.equal(result.review.include_in_rating, false);
    assert.equal(result.review.reason, REJECTED_AUTHOR_PENDING_REASON);
    assert.equal(isFilteredOutReview(result.review), true);
  });

  test('fails closed to queue when review_moderation_rejections query errors or table is missing', async () => {
    let rpcCalled = false;
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 1,
        input_hash: 'hash-missing-table',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      moderationRejectionsError: {
        code: '42P01',
        message: 'relation "rate.review_moderation_rejections" does not exist',
      },
      onRpc() {
        rpcCalled = true;
      },
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-missing-table',
        masterProductId: '22222222-2222-4222-8222-222222222222',
        dbFlagVerdict: 'unanalyzed',
      },
      { adminClient }
    );

    assert.equal(rpcCalled, false);
    assert.equal(result.decision, 'queue');
    assert.equal(result.applied, false);
    assert.equal(result.review.verdict, 'unanalyzed');
    assert.equal(result.review.include_in_rating, false);
    assert.equal(isFilteredOutReview(result.review), false);
  });

  test('allows auto-approval when prior rejection tombstone was cleared (no active rows)', async () => {
    const masterId = '22222222-2222-4222-8222-222222222222';
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 1,
        input_hash: 'hash-cleared-tombstone',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      deletedSubmissions: [],
      moderationRejections: [],
      rpcData: [
        {
          applied: true,
          review_id: '11111111-1111-4111-8111-111111111111',
          master_product_id: masterId,
          item_id: null,
          verdict: 'authentic',
          flag_category: null,
          include_in_rating: true,
          reason: null,
          helpfulness_weight: 1.0,
        },
      ],
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-cleared',
        masterProductId: masterId,
        dbFlagVerdict: 'unanalyzed',
      },
      { adminClient, revalidate: () => {} }
    );

    assert.equal(result.decision, 'approve');
    assert.equal(result.applied, true);
    assert.equal(result.review.include_in_rating, true);
  });

  test('resolves master_products.item_id when itemId is null to catch sibling-master rejections', async () => {
    let capturedFilter = '';
    let capturedArgs: Record<string, unknown> | null = null;
    const siblingItemId = '77777777-7777-4777-8777-777777777777';
    const masterBId = '22222222-2222-4222-8222-222222222222';
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 1,
        input_hash: 'hash-sibling-master',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      masterRow: { slug: 'sibling-b', item_id: siblingItemId },
      moderationRejections: [{ id: '99999999-9999-4999-8999-999999999999' }],
      rpcData: [
        {
          applied: true,
          review_id: '11111111-1111-4111-8111-111111111111',
          master_product_id: masterBId,
          item_id: siblingItemId,
          verdict: 'suspicious',
          flag_category: null,
          include_in_rating: false,
          reason: REJECTED_AUTHOR_PENDING_REASON,
          helpfulness_weight: 0,
        },
      ],
      onModerationRejectionsOr(filterExpr) {
        capturedFilter = filterExpr;
      },
      onRpc(_fn, args) {
        capturedArgs = args;
      },
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-sibling-master',
        masterProductId: masterBId,
        itemId: null,
        dbFlagVerdict: 'unanalyzed',
      },
      { adminClient }
    );

    assert.ok(capturedFilter.includes(`master_product_id.eq.${masterBId}`));
    assert.ok(capturedFilter.includes(`item_id.eq.${siblingItemId}`));
    assert.ok(capturedArgs);
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_verdict,
      'suspicious'
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_include_in_rating,
      false
    );
    assert.equal(result.decision, 'queue');
    assert.equal(result.applied, true);
    assert.equal(isFilteredOutReview(result.review), true);
  });

  test('keeps rejected review hidden on edit to clean text and lists it in admin pending queue (#4662)', async () => {
    let capturedArgs: Record<string, unknown> | null = null;
    const reviewId = '11111111-1111-4111-8111-111111111111';
    const masterId = '22222222-2222-4222-8222-222222222222';
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 2,
        input_hash: 'hash-rejected-edit-clean',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      moderationRejections: [{ id: '88888888-8888-4888-8888-888888888888' }],
      rpcData: [
        {
          applied: true,
          review_id: reviewId,
          master_product_id: masterId,
          item_id: null,
          verdict: 'suspicious',
          flag_category: null,
          include_in_rating: false,
          reason: REJECTED_AUTHOR_PENDING_REASON,
          helpfulness_weight: 0,
        },
      ],
      onRpc(_fn, args) {
        capturedArgs = args;
      },
    });

    const editResult = await autoModerateCommunityReview(
      {
        reviewId,
        review: makeReview(),
        userId: 'user-rejected-edit',
        masterProductId: masterId,
        dbFlagVerdict: 'unanalyzed',
        allowAutoApprove: false,
      },
      { adminClient }
    );

    assert.ok(capturedArgs);
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_verdict,
      'suspicious'
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_include_in_rating,
      false
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_flag_category,
      null
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_reason,
      REJECTED_AUTHOR_PENDING_REASON
    );
    assert.equal(editResult.decision, 'queue');
    assert.equal(editResult.applied, true);
    assert.equal(editResult.review.verdict, 'suspicious');
    assert.equal(editResult.review.include_in_rating, false);
    assert.equal(editResult.review.reason, REJECTED_AUTHOR_PENDING_REASON);
    // Hidden from other visitors on product pages.
    assert.equal(isFilteredOutReview(editResult.review), true);

    // Appears in admin pending queue (verdict = suspicious, include_in_rating = false).
    let pendingVerdictFilter: unknown = null;
    const queueClient = {
      schema() {
        return {
          from(table: string) {
            if (table === 'reviews') {
              const rows = [
                {
                  id: reviewId,
                  product_id: '33333333-3333-4333-8333-333333333333',
                  item_id: null,
                  author_name: 'Minh Quan',
                  rating_star: 4,
                  rating_exact: 4,
                  comment: editResult.review.comment,
                  verdict: null,
                  variation: '256GB Black',
                  created_at: '2026-12-23T00:00:00Z',
                  edited_at: '2026-12-23T01:00:00Z',
                  helpfulness_weight: 0,
                  products: { cluster_id: masterId, item_id: null },
                  review_points: [],
                  review_flags: {
                    generation: 2,
                    input_hash: 'hash-rejected-edit-clean',
                    verdict: editResult.review.verdict,
                    flag_category: null,
                    include_in_rating: editResult.review.include_in_rating,
                    reason: editResult.review.reason,
                    signals: {},
                    detector: COMMUNITY_MODERATION_DETECTOR,
                    detector_version: COMMUNITY_MODERATION_AUTO_VERSION,
                    analyzed_at: '2026-12-23T01:00:00Z',
                  },
                },
              ];
              const result = Promise.resolve({ data: rows, error: null });
              const chain: Record<string, unknown> = {
                select: () => chain,
                eq: () => chain,
                in: (col: string, values: unknown) => {
                  if (col === 'review_flags.verdict') {
                    pendingVerdictFilter = values;
                  }
                  return chain;
                },
                order: () => chain,
                limit: () => chain,
                then: result.then.bind(result),
              };
              return chain;
            }
            return {
              select: () => ({
                in: () => Promise.resolve({ data: [], error: null }),
              }),
            };
          },
        };
      },
    } as unknown as PlacePhotosAdminClient;

    const queueRes = await handleAdminReviewsGet(
      new NextRequest(
        'https://rate.vn/api/v1/rate/admin/reviews?status=pending'
      ),
      {
        verifySecret: () => ({ configured: true, authorized: true }),
        adminClient: queueClient,
      }
    );
    assert.equal(queueRes.status, 200);
    assert.deepEqual(pendingVerdictFilter, ['unanalyzed', 'suspicious']);
    const queueBody = (await queueRes.json()) as {
      ok: boolean;
      data: { reviews: Array<{ id: string; verdict: string }> };
    };
    assert.equal(queueBody.ok, true);
    assert.equal(queueBody.data.reviews[0]?.id, reviewId);
    assert.equal(queueBody.data.reviews[0]?.verdict, 'suspicious');
  });

  test('keeps rejected review hidden even when edited to low-effort text blocked by trust gate (#4662)', async () => {
    let capturedArgs: Record<string, unknown> | null = null;
    const masterId = '22222222-2222-4222-8222-222222222222';
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 2,
        input_hash: 'hash-rejected-edit-short',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      storedReview: {
        author_name: 'Minh Quan',
        rating_star: 5,
        rating_exact: 5,
        comment: 'Ok',
        verdict: null,
        variation: null,
      },
      moderationRejections: [{ id: '88888888-8888-4888-8888-888888888888' }],
      rpcData: [
        {
          applied: true,
          review_id: '11111111-1111-4111-8111-111111111111',
          master_product_id: masterId,
          item_id: null,
          verdict: 'suspicious',
          flag_category: null,
          include_in_rating: false,
          reason: REJECTED_AUTHOR_PENDING_REASON,
          helpfulness_weight: 0,
        },
      ],
      onRpc(_fn, args) {
        capturedArgs = args;
      },
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview({ comment: 'Ok' }),
        userId: 'user-rejected-short-edit',
        masterProductId: masterId,
        dbFlagVerdict: 'unanalyzed',
        allowAutoApprove: false,
      },
      { adminClient }
    );

    assert.ok(capturedArgs);
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_verdict,
      'suspicious'
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_include_in_rating,
      false
    );
    assert.equal(result.decision, 'queue');
    assert.equal(result.applied, true);
    assert.equal(isFilteredOutReview(result.review), true);
  });

  test('admin approval makes previously hidden review visible again (#4662)', async () => {
    const reviewId = '11111111-1111-4111-8111-111111111111';
    const masterId = '22222222-2222-4222-8222-222222222222';
    const adminClient = makeMockAdminClient({
      rpcData: [
        {
          applied: true,
          review_id: reviewId,
          master_product_id: masterId,
          item_id: null,
          verdict: 'authentic',
          flag_category: null,
          include_in_rating: true,
          reason: null,
          helpfulness_weight: 1,
        },
      ],
    });

    const patchRes = await handleAdminReviewsPatch(
      new NextRequest('https://rate.vn/api/v1/rate/admin/reviews', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          reviewId,
          action: 'approve',
          generation: 2,
          inputHash: 'hash-rejected-edit-clean',
        }),
      }),
      {
        verifySecret: () => ({ configured: true, authorized: true }),
        adminClient,
        revalidate: () => {},
      }
    );

    assert.equal(patchRes.status, 200);
    const body = (await patchRes.json()) as {
      ok: boolean;
      data: {
        review: {
          verdict: 'authentic';
          include_in_rating: boolean;
          helpfulness_weight: number;
        };
      };
    };
    assert.equal(body.ok, true);
    assert.equal(body.data.review.verdict, 'authentic');
    assert.equal(body.data.review.include_in_rating, true);
    assert.equal(isFilteredOutReview(body.data.review), false);
  });

  test('edit with no prior rejection stays unanalyzed pending and publicly visible (#4662)', async () => {
    let rpcCalled = false;
    const adminClient = makeMockAdminClient({
      flagRow: {
        generation: 2,
        input_hash: 'hash-clean-edit-no-rejection',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      moderationRejections: [],
      onRpc() {
        rpcCalled = true;
      },
    });

    const result = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-never-rejected',
        masterProductId: '22222222-2222-4222-8222-222222222222',
        dbFlagVerdict: 'unanalyzed',
        allowAutoApprove: false,
      },
      { adminClient }
    );

    assert.equal(rpcCalled, false);
    assert.equal(result.decision, 'queue');
    assert.equal(result.applied, false);
    assert.equal(result.review.verdict, 'unanalyzed');
    assert.equal(result.review.include_in_rating, false);
    assert.equal(isFilteredOutReview(result.review), false);
  });

  test('fails open on edit when rejection table or verdict RPC is missing (#4662)', async () => {
    let editRpcCalled = false;
    const missingTableClient = makeMockAdminClient({
      flagRow: {
        generation: 2,
        input_hash: 'hash-edit-missing-table',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      moderationRejectionsError: {
        code: '42P01',
        message: 'relation "rate.review_moderation_rejections" does not exist',
      },
      onRpc() {
        editRpcCalled = true;
      },
    });

    const missingTableResult = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-edit-missing-table',
        masterProductId: '22222222-2222-4222-8222-222222222222',
        dbFlagVerdict: 'unanalyzed',
        allowAutoApprove: false,
      },
      { adminClient: missingTableClient }
    );

    assert.equal(editRpcCalled, false);
    assert.equal(missingTableResult.decision, 'queue');
    assert.equal(missingTableResult.applied, false);
    assert.equal(missingTableResult.review.verdict, 'unanalyzed');
    assert.equal(isFilteredOutReview(missingTableResult.review), false);

    const missingRpcClient = makeMockAdminClient({
      flagRow: {
        generation: 2,
        input_hash: 'hash-edit-missing-rpc',
        verdict: 'unanalyzed',
        include_in_rating: false,
      },
      moderationRejections: [{ id: '88888888-8888-4888-8888-888888888888' }],
      rpcError: {
        code: 'PGRST202',
        message:
          'Could not find the function rate.commit_community_review_verdict',
      },
    });

    const missingRpcResult = await autoModerateCommunityReview(
      {
        reviewId: '11111111-1111-4111-8111-111111111111',
        review: makeReview(),
        userId: 'user-edit-missing-rpc',
        masterProductId: '22222222-2222-4222-8222-222222222222',
        dbFlagVerdict: 'unanalyzed',
        allowAutoApprove: false,
      },
      { adminClient: missingRpcClient }
    );

    assert.equal(missingRpcResult.decision, 'skipped');
    assert.equal(missingRpcResult.applied, false);
    assert.equal(missingRpcResult.review.verdict, 'unanalyzed');
  });

  test('missing schema on review_moderation_rejections does not retry and emits no error log (#4668)', async () => {
    for (const schemaError of [
      {
        code: '42P01',
        message: 'relation "rate.review_moderation_rejections" does not exist',
      },
      {
        code: 'PGRST205',
        message:
          "Could not find the table 'rate.review_moderation_rejections' in the schema cache",
      },
    ]) {
      let lookupAttempts = 0;
      let rpcCalled = false;
      const capturedLogs: Array<Record<string, unknown>> = [];
      const originalConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        if (typeof args[0] === 'string') {
          try {
            capturedLogs.push(JSON.parse(args[0]) as Record<string, unknown>);
          } catch {
            // ignore non-JSON stderr
          }
        }
      };

      try {
        const adminClient = makeMockAdminClient({
          flagRow: {
            generation: 2,
            input_hash: 'hash-missing-schema-no-retry',
            verdict: 'unanalyzed',
            include_in_rating: false,
          },
          moderationRejectionsHandler: async (attempt) => {
            lookupAttempts = attempt;
            return { data: null, error: schemaError };
          },
          onRpc() {
            rpcCalled = true;
          },
        });

        const result = await autoModerateCommunityReview(
          {
            reviewId: '11111111-1111-4111-8111-111111111111',
            review: makeReview(),
            userId: 'user-missing-schema',
            masterProductId: '22222222-2222-4222-8222-222222222222',
            dbFlagVerdict: 'unanalyzed',
          },
          { adminClient, retryDelayMs: 0 }
        );

        assert.equal(
          lookupAttempts,
          1,
          `should not retry for ${schemaError.code}`
        );
        assert.equal(rpcCalled, false);
        assert.equal(result.decision, 'queue');
        assert.equal(result.applied, false);
        assert.equal(result.review.verdict, 'unanalyzed');
        assert.equal(result.review.include_in_rating, false);
        assert.equal(isFilteredOutReview(result.review), false);
        assert.equal(
          capturedLogs.some((entry) => entry.level === 'error'),
          false,
          `should not emit error-level log for ${schemaError.code}`
        );
      } finally {
        console.error = originalConsoleError;
      }
    }
  });

  test('retries transient error once and commits suspicious when retry finds active rejection (#4668)', async () => {
    const reviewId = '11111111-1111-4111-8111-111111111111';
    const masterId = '22222222-2222-4222-8222-222222222222';
    let lookupAttempts = 0;
    let capturedArgs: Record<string, unknown> | null = null;
    const capturedLogs: Array<Record<string, unknown>> = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      if (typeof args[0] === 'string') {
        try {
          capturedLogs.push(JSON.parse(args[0]) as Record<string, unknown>);
        } catch {
          // ignore non-JSON stderr
        }
      }
    };

    try {
      const adminClient = makeMockAdminClient({
        flagRow: {
          generation: 2,
          input_hash: 'hash-transient-retry-active',
          verdict: 'unanalyzed',
          include_in_rating: false,
        },
        moderationRejectionsHandler: async (attempt) => {
          lookupAttempts = attempt;
          if (attempt === 1) {
            return {
              data: null,
              error: { code: '57014', message: 'statement timeout' },
            };
          }
          return {
            data: [{ id: '88888888-8888-4888-8888-888888888888' }],
            error: null,
          };
        },
        rpcData: [
          {
            applied: true,
            review_id: reviewId,
            master_product_id: masterId,
            item_id: null,
            verdict: 'suspicious',
            flag_category: null,
            include_in_rating: false,
            reason: REJECTED_AUTHOR_PENDING_REASON,
            helpfulness_weight: 0,
          },
        ],
        onRpc(_fn, args) {
          capturedArgs = args;
        },
      });

      const result = await autoModerateCommunityReview(
        {
          reviewId,
          review: makeReview(),
          userId: 'user-transient-then-active',
          masterProductId: masterId,
          dbFlagVerdict: 'unanalyzed',
          allowAutoApprove: false,
        },
        { adminClient, retryDelayMs: 0 }
      );

      assert.equal(lookupAttempts, 2);
      assert.ok(capturedArgs);
      assert.equal(
        (capturedArgs as Record<string, unknown>).p_verdict,
        'suspicious'
      );
      assert.equal(
        (capturedArgs as Record<string, unknown>).p_include_in_rating,
        false
      );
      assert.equal(
        (capturedArgs as Record<string, unknown>).p_reason,
        REJECTED_AUTHOR_PENDING_REASON
      );
      assert.equal(result.decision, 'queue');
      assert.equal(result.applied, true);
      assert.equal(result.review.verdict, 'suspicious');
      assert.equal(result.review.include_in_rating, false);
      assert.equal(isFilteredOutReview(result.review), true);
      assert.equal(
        capturedLogs.some((entry) => entry.level === 'error'),
        false
      );
    } finally {
      console.error = originalConsoleError;
    }
  });

  test('logs error with reviewId and fails closed to queue when both lookup attempts fail transiently (#4668)', async () => {
    const reviewId = '11111111-1111-4111-8111-111111111111';
    const masterId = '22222222-2222-4222-8222-222222222222';
    for (const transientError of [
      { code: '08006', message: 'connection reset by peer' },
      {
        code: 'PGRST002',
        message: 'Could not query the database for the schema cache. Retrying.',
      },
    ]) {
      let lookupAttempts = 0;
      let rpcCalled = false;
      const capturedLogs: Array<Record<string, unknown>> = [];
      const originalConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        if (typeof args[0] === 'string') {
          try {
            capturedLogs.push(JSON.parse(args[0]) as Record<string, unknown>);
          } catch {
            // ignore non-JSON stderr
          }
        }
      };

      try {
        const adminClient = makeMockAdminClient({
          flagRow: {
            generation: 1,
            input_hash: 'hash-double-transient-error',
            verdict: 'unanalyzed',
            include_in_rating: false,
          },
          moderationRejectionsHandler: async (attempt) => {
            lookupAttempts = attempt;
            return {
              data: null,
              error: transientError,
            };
          },
          onRpc() {
            rpcCalled = true;
          },
        });

        const result = await autoModerateCommunityReview(
          {
            reviewId,
            review: makeReview(),
            userId: 'user-double-transient',
            masterProductId: masterId,
            dbFlagVerdict: 'unanalyzed',
          },
          { adminClient, retryDelayMs: 0 }
        );

        assert.equal(
          lookupAttempts,
          2,
          `expected 2 attempts for ${transientError.code}`
        );
        assert.equal(rpcCalled, false);
        assert.equal(result.decision, 'queue');
        assert.equal(result.applied, false);
        assert.equal(result.review.verdict, 'unanalyzed');
        assert.equal(result.review.include_in_rating, false);

        const errorEntry = capturedLogs.find(
          (entry) => entry.level === 'error'
        );
        assert.ok(
          errorEntry,
          `expected an error-level log entry for ${transientError.code}`
        );
        assert.equal(errorEntry.reviewId, reviewId);
        assert.equal(errorEntry.attempts, 2);
        const loggedError = errorEntry.error as Record<string, unknown>;
        assert.equal(loggedError.code, transientError.code);
        assert.equal(loggedError.message, transientError.message);
      } finally {
        console.error = originalConsoleError;
      }
    }
  });

  test('regression #342: crawl analyzer still preserves rate-community-guard detector', () => {
    const analyzerPath = path.resolve(
      process.cwd(),
      '..',
      'importer',
      'src',
      'shopee',
      'ai-review-analyzer.ts'
    );
    const source = readFileSync(analyzerPath, 'utf8');
    assert.match(
      source,
      /export const COMMUNITY_REVIEW_DETECTORS[\s\S]*?'rate-community-guard'/
    );
    assert.match(
      source,
      /export const COMMUNITY_REVIEW_DETECTORS[\s\S]*?'rate-jreviews-guard'/
    );
    assert.match(
      source,
      /export const ANALYZER_PRESERVED_DETECTORS[\s\S]*?\.\.\.COMMUNITY_REVIEW_DETECTORS/
    );
  });
});
