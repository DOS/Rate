import assert from 'node:assert/strict';
import { LLM_REVIEW_SUMMARY_PREFIX } from '@repo/shared-data/rules';
import {
  isBoilerplateReviewSummary,
  isGenericFallbackPro,
  listingReviewSummary,
} from '../analyzer-copy';
import {
  getMasterProductReviewSummary,
  resetRateClientForTests,
} from '../rate-api';
import type { ReviewItem } from '../rate-domain';

const SUMMARY_DEFAULT_NEW =
  'Lần phân tích gần nhất (một nơi bán) đã xét 12 đánh giá: giữ lại 9 đánh giá thực chất và loại bỏ 3 đánh giá rác, nhận xu, ảo hoặc bom hàng.';
const SUMMARY_NO_AUTH_NEW =
  'Lần phân tích gần nhất (một nơi bán) chưa thấy đánh giá thực chất sau khi lọc 4 bình luận rác/nhận xu.';
const SUMMARY_DEFAULT_LEGACY_JREVIEWS =
  'Đã phân tích 10 đánh giá: giữ lại 10 đánh giá thực chất (điểm JReviews có trọng số: 5/5★) và loại bỏ 0 đánh giá rác/nhận xu/seeding/bom hàng khỏi điểm tổng.';
const SUMMARY_DEFAULT_LEGACY_RATE =
  'Đã phân tích 12 đánh giá: giữ lại 9 đánh giá thực chất (điểm Rate có trọng số: 4.37/5★) và loại bỏ 3 đánh giá rác/nhận xu/seeding/bom hàng khỏi điểm tổng.';
const SUMMARY_NO_AUTH_LEGACY =
  'Chưa có đánh giá thực chất sau khi lọc 4 bình luận rác/nhận xu.';
const GENERIC_FALLBACK_PRO = 'Nhận phản hồi tích cực từ người dùng thực tế';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeReview(
  id: string,
  verdict: ReviewItem['verdict'],
  flagCategory: ReviewItem['flag_category']
): ReviewItem {
  return {
    id,
    author_name: `Buyer ${id}`,
    rating_star: verdict === 'authentic' ? 5 : 2,
    comment: 'Detailed user feedback on battery and display.',
    variation: null,
    created_at: '2026-12-01T00:00:00Z',
    reviewer_type: 'user',
    upvotes: 1,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1,
    include_in_rating: verdict === 'authentic',
    criteria_ratings: {},
    verdict,
    fake_probability: verdict === 'authentic' ? 0.05 : 0.9,
    flag_category: flagCategory,
    reason: null,
    signals: null,
  };
}

interface MockAnalysisRow {
  product_id: string;
  total_reviews_analyzed: number;
  authenticity_score: number;
  ai_summary: unknown;
  pros: string[] | null;
  cons: string[] | null;
  analyzed_at: string;
}

async function withMockedReviewAnalysis<T>(
  listingIds: string[],
  analysisRows: MockAnalysisRow[],
  run: () => Promise<T>
): Promise<T> {
  const urlEnv = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');
  const anonEnv = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');
  const prevUrl = process.env[urlEnv];
  const prevAnon = process.env[anonEnv];
  const prevFetch = globalThis.fetch;

  process.env[urlEnv] = prevUrl || 'https://stub.supabase.test';
  process.env[anonEnv] = prevAnon || 'stub-public-token';
  resetRateClientForTests();

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (url.includes('/rest/v1/products')) {
      const params = new URL(url).searchParams;
      const offset = Number(params.get('offset') ?? 0);
      const limit = Number(params.get('limit') ?? listingIds.length);
      return jsonResponse(
        200,
        listingIds.slice(offset, offset + limit).map((id) => ({ id }))
      );
    }

    if (url.includes('/rest/v1/review_analysis')) {
      return jsonResponse(200, analysisRows);
    }

    return jsonResponse(200, []);
  }) as typeof fetch;

  try {
    return await run();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env[urlEnv];
    else process.env[urlEnv] = prevUrl;
    if (prevAnon === undefined) delete process.env[anonEnv];
    else process.env[anonEnv] = prevAnon;
    resetRateClientForTests();
  }
}

async function main() {
  console.warn('🧪 Review summary hygiene suite (DOS/Rate#3866)');

  // 1. isBoilerplateReviewSummary classifies count-only templates and empties.
  for (const sample of [
    SUMMARY_DEFAULT_NEW,
    SUMMARY_NO_AUTH_NEW,
    SUMMARY_DEFAULT_LEGACY_JREVIEWS,
    SUMMARY_DEFAULT_LEGACY_RATE,
    SUMMARY_NO_AUTH_LEGACY,
    `  ${SUMMARY_DEFAULT_NEW.normalize('NFD')}  `,
    '',
    '   \t\n ',
    '\uD800',
    ' '.repeat(4_001) + 'Pin tốt.',
    null,
    undefined,
    123 as unknown as string,
    {} as unknown as string,
  ]) {
    assert.equal(
      isBoilerplateReviewSummary(sample),
      true,
      `expected boilerplate=true for: ${String(sample)}`
    );
  }

  for (const genuine of [
    'Pin dùng bền cả ngày, màn hình hiển thị ngoài trời rõ nét.',
    `${LLM_REVIEW_SUMMARY_PREFIX}Pin bền, loa rõ nhưng máy hơi nóng khi chơi game nặng.`,
    'Buyers praise battery endurance and bright display.',
    'Sản phẩm đạt 4.8/5 sao, người mua rất hài lòng.',
    'a'.repeat(5_000),
  ]) {
    assert.equal(
      isBoilerplateReviewSummary(genuine),
      false,
      `expected boilerplate=false for: ${genuine.slice(0, 80)}`
    );
  }

  // Backward compatibility: listingReviewSummary still rewords templates directly.
  assert.equal(
    listingReviewSummary(SUMMARY_DEFAULT_NEW),
    SUMMARY_DEFAULT_NEW,
    'listingReviewSummary keeps backward compatibility for direct callers'
  );

  // 2. isGenericFallbackPro classifies the canned pro and empties.
  for (const generic of [
    GENERIC_FALLBACK_PRO,
    `  ${GENERIC_FALLBACK_PRO}  `,
    GENERIC_FALLBACK_PRO.normalize('NFD'),
    '',
    '   ',
    '\uD800',
    ' '.repeat(4_001) + 'Pin tốt',
    null,
    undefined,
    123 as unknown as string,
    {} as unknown as string,
  ]) {
    assert.equal(
      isGenericFallbackPro(generic),
      true,
      `expected genericFallbackPro=true for: ${String(generic)}`
    );
  }

  for (const concrete of [
    'Thời lượng pin tốt',
    'Màn hình AMOLED sắc nét',
    'Fast 65W charging',
    `${GENERIC_FALLBACK_PRO} về thời lượng pin bền bỉ`,
    'a'.repeat(5_000),
  ]) {
    assert.equal(
      isGenericFallbackPro(concrete),
      false,
      `expected genericFallbackPro=false for: ${concrete.slice(0, 80)}`
    );
  }

  // 3. getMasterProductReviewSummary suppresses boilerplate summaries & generic pros
  //    while preserving metrics and concrete cons.
  const reviews: ReviewItem[] = [
    makeReview('r1', 'authentic', 'authentic'),
    makeReview('r2', 'authentic', 'authentic'),
    makeReview('r3', 'suspicious', 'low_value_coin_spam'),
    makeReview('r4', 'fake', 'seeding_fake'),
  ];

  await withMockedReviewAnalysis(
    ['listing-1', 'listing-2'],
    [
      {
        product_id: 'listing-1',
        total_reviews_analyzed: 12,
        authenticity_score: 75,
        ai_summary: SUMMARY_DEFAULT_NEW,
        pros: [GENERIC_FALLBACK_PRO],
        cons: ['Sạc đi kèm công suất thấp'],
        analyzed_at: '2026-12-14T08:00:00Z',
      },
      {
        product_id: 'listing-2',
        total_reviews_analyzed: 8,
        authenticity_score: 80,
        ai_summary: SUMMARY_DEFAULT_LEGACY_JREVIEWS,
        pros: [`  ${GENERIC_FALLBACK_PRO.normalize('NFD')}  `, ''],
        cons: ['Vỏ nhựa dễ bám vân tay'],
        analyzed_at: '2026-12-10T08:00:00Z',
      },
    ],
    async () => {
      const summary = await getMasterProductReviewSummary(
        'master-boilerplate-only',
        reviews
      );
      assert.equal(summary.ai_summary, null);
      assert.deepEqual(summary.pros, []);
      assert.deepEqual(summary.cons, [
        'Sạc đi kèm công suất thấp',
        'Vỏ nhựa dễ bám vân tay',
      ]);
      assert.equal(summary.total_analyzed, 20);
      assert.equal(summary.authentic_pct, 50);
      assert.equal(summary.suspicious_pct, 25);
      assert.equal(summary.fake_pct, 25);
    }
  );

  // 4. Skips a newer heuristic-only listing (and whitespace-only rows) to pick
  //    an older listing's real LLM summary, while filtering generic pros.
  await withMockedReviewAnalysis(
    ['listing-newest', 'listing-middle', 'listing-older'],
    [
      {
        product_id: 'listing-newest',
        total_reviews_analyzed: 2,
        authenticity_score: 100,
        ai_summary: '   ',
        pros: [GENERIC_FALLBACK_PRO],
        cons: [],
        analyzed_at: '2026-12-14T10:00:00Z',
      },
      {
        product_id: 'listing-middle',
        total_reviews_analyzed: 5,
        authenticity_score: 90,
        ai_summary: SUMMARY_NO_AUTH_NEW,
        pros: [GENERIC_FALLBACK_PRO, 'Đóng gói chắc chắn'],
        cons: ['Giao hơi lâu'],
        analyzed_at: '2026-12-13T10:00:00Z',
      },
      {
        product_id: 'listing-older',
        total_reviews_analyzed: 33,
        authenticity_score: 95,
        ai_summary: 'Pin dùng thoải mái cả ngày, màn hình sáng rõ ngoài trời.',
        pros: ['Thời lượng pin tốt', GENERIC_FALLBACK_PRO, 'Màn hình sắc nét'],
        cons: ['Không có củ sạc trong hộp'],
        analyzed_at: '2026-12-01T10:00:00Z',
      },
    ],
    async () => {
      const summary = await getMasterProductReviewSummary(
        'master-mixed-listings',
        reviews
      );
      assert.equal(
        summary.ai_summary,
        `${LLM_REVIEW_SUMMARY_PREFIX}Pin dùng thoải mái cả ngày, màn hình sáng rõ ngoài trời.`
      );
      assert.deepEqual(summary.pros, [
        'Đóng gói chắc chắn',
        'Thời lượng pin tốt',
        'Màn hình sắc nét',
      ]);
      assert.deepEqual(summary.cons, [
        'Giao hơi lâu',
        'Không có củ sạc trong hộp',
      ]);
      assert.equal(summary.total_analyzed, 40);
      assert.equal(summary.authentic_pct, 50);
      assert.equal(summary.suspicious_pct, 25);
      assert.equal(summary.fake_pct, 25);
    }
  );

  // 5. Preserves #1244 semantics: when the newest genuine LLM summary is hidden
  //    because it quotes a score/count, it does NOT fall back to an older batch.
  await withMockedReviewAnalysis(
    ['listing-new-llm-bad', 'listing-old-llm-good'],
    [
      {
        product_id: 'listing-new-llm-bad',
        total_reviews_analyzed: 10,
        authenticity_score: 90,
        ai_summary: 'Sản phẩm đạt 4.8/5 sao và được người mua khen nhiều.',
        pros: ['Pin trâu'],
        cons: [],
        analyzed_at: '2026-12-14T10:00:00Z',
      },
      {
        product_id: 'listing-old-llm-good',
        total_reviews_analyzed: 15,
        authenticity_score: 92,
        ai_summary: 'Máy chạy mượt, ít nóng khi dùng tác vụ văn phòng.',
        pros: ['Hiệu năng ổn định'],
        cons: [],
        analyzed_at: '2026-12-01T10:00:00Z',
      },
    ],
    async () => {
      const summary = await getMasterProductReviewSummary(
        'master-1244-guard',
        []
      );
      assert.equal(summary.ai_summary, null);
      assert.deepEqual(summary.pros, ['Pin trâu', 'Hiệu năng ổn định']);
      assert.equal(summary.total_analyzed, 25);
      assert.equal(summary.authentic_pct, 91.2);
      assert.equal(summary.fake_pct, 8.8);
    }
  );

  // 6. Legacy summaryNoAuthentic is also suppressed cleanly.
  await withMockedReviewAnalysis(
    ['listing-legacy-no-auth'],
    [
      {
        product_id: 'listing-legacy-no-auth',
        total_reviews_analyzed: 4,
        authenticity_score: 0,
        ai_summary: SUMMARY_NO_AUTH_LEGACY,
        pros: [],
        cons: [],
        analyzed_at: '2026-11-01T00:00:00Z',
      },
    ],
    async () => {
      const summary = await getMasterProductReviewSummary(
        'master-legacy-no-auth',
        []
      );
      assert.equal(summary.ai_summary, null);
      assert.deepEqual(summary.pros, []);
      assert.equal(summary.total_analyzed, 4);
      assert.equal(summary.authentic_pct, 0);
      assert.equal(summary.fake_pct, 100);
    }
  );

  // 7. Non-string ai_summary values (e.g., malformed JSON/object/number) are
  //    ignored safely instead of leaking "[object Object]" or throwing.
  await withMockedReviewAnalysis(
    ['listing-non-string-obj', 'listing-non-string-num', 'listing-real-llm'],
    [
      {
        product_id: 'listing-non-string-obj',
        total_reviews_analyzed: 3,
        authenticity_score: 100,
        ai_summary: { unexpected: true },
        pros: [GENERIC_FALLBACK_PRO],
        cons: [],
        analyzed_at: '2026-12-14T11:00:00Z',
      },
      {
        product_id: 'listing-non-string-num',
        total_reviews_analyzed: 4,
        authenticity_score: 100,
        ai_summary: 12345,
        pros: [],
        cons: [],
        analyzed_at: '2026-12-14T10:30:00Z',
      },
      {
        product_id: 'listing-real-llm',
        total_reviews_analyzed: 5,
        authenticity_score: 90,
        ai_summary: 'Loa ngoài to rõ, kết nối ổn định.',
        pros: ['Loa to rõ'],
        cons: [],
        analyzed_at: '2026-12-12T10:00:00Z',
      },
    ],
    async () => {
      const summary = await getMasterProductReviewSummary(
        'master-non-string-summary',
        []
      );
      assert.equal(
        summary.ai_summary,
        `${LLM_REVIEW_SUMMARY_PREFIX}Loa ngoài to rõ, kết nối ổn định.`
      );
      assert.deepEqual(summary.pros, ['Loa to rõ']);
      assert.equal(summary.total_analyzed, 12);
    }
  );

  console.warn('✅ Review summary hygiene suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
