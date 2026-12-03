/**
 * DOS/Rate#2108: Multi-category review analyzer, v8 AI prompts, and ArenaSpecSyncer audit groups.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { RATING_CRITERIA_ALL_CATEGORIES, getRatingCriteria } from '@repo/shared-data/rules';
import {
  AiReviewAnalyzer,
  assessReview6Axes,
  isShippingOnlyComment,
  type ShippingCommentContext,
} from '../ai-review-analyzer.js';
import {
  RATING_CRITERIA_REAL_ESTATE_VERSION,
  RATING_CRITERIA_V2_VERSION,
  RATING_CRITERIA_V3_VERSION,
  RATING_CRITERIA_V4_VERSION,
  RATING_CRITERIA_V5_VERSION,
  RATING_CRITERIA_V6_VERSION,
  RATING_CRITERIA_V7_VERSION,
  RATING_CRITERIA_V8_VERSION,
  RATING_CRITERIA_VERSION,
  checkReviewPoints,
  getRatingCriteriaVersion,
  reviewAiInstructions,
} from '../review-ai-prompt.js';
import { ArenaSpecSyncer } from '../arena-spec-syncer.js';

describe('DOS/Rate#2108 multi-category review analyzer & AI batch prompt', () => {
  it('keeps substantive reviews mentioning delivery/installation/onboarding across TVs, appliances, services, and real estate', () => {
    const shippingOnlyText = 'Giao hàng nhanh, shipper thân thiện, đóng gói cẩn thận.';
    const cases: Array<{
      label: string;
      comment: string;
      context: ShippingCommentContext;
    }> = [
      {
        label: 'tvs',
        comment: 'Giao hàng nhanh, lắp đặt treo tường gọn, hình ảnh 4K sắc nét và âm thanh rõ.',
        context: { entityType: 'product', categorySlug: 'tvs' },
      },
      {
        label: 'air-conditioners',
        comment: 'Giao hàng đúng hẹn, lắp đặt gọn gàng, điều hòa làm lạnh sâu và chạy rất êm.',
        context: { entityType: 'product', categorySlug: 'air-conditioners' },
      },
      {
        label: 'refrigerators',
        comment: 'Shipper giao hàng lên lầu, tủ lạnh giữ nhiệt tốt, ngăn đông rộng rãi.',
        context: { entityType: 'product', categorySlug: 'refrigerators' },
      },
      {
        label: 'washing-machines',
        comment: 'Giao hàng nhanh, thợ lắp đặt máy giặt cẩn thận, vắt êm không rung.',
        context: { entityType: 'product', categorySlug: 'washing-machines' },
      },
      {
        label: 'air-purifiers',
        comment: 'Đóng gói kỹ, giao hàng nhanh, lọc bụi mịn PM2.5 và khử mùi rất hiệu quả.',
        context: { entityType: 'product', categorySlug: 'air-purifiers' },
      },
      {
        label: 'bank-savings',
        comment: 'Giao hàng hồ sơ nhanh, lãi suất kỳ hạn 6 tháng cao và gửi online trên app tiện.',
        context: { entityType: 'service', categorySlug: 'bank-savings' },
      },
      {
        label: 'credit-cards',
        comment: 'Giao hàng thẻ nhanh, mở thẻ online gọn và hoàn tiền cashback siêu thị tốt.',
        context: { entityType: 'service', categorySlug: 'credit-cards' },
      },
      {
        label: 'internet-telecom',
        comment:
          'Giao hàng router nhanh, kỹ thuật viên lắp đặt cáp quang gọn, tốc độ mạng ổn định.',
        context: { entityType: 'service', categorySlug: 'internet-telecom' },
      },
      {
        label: 'vps-hosting',
        comment: 'Giao hàng hóa đơn nhanh, VPS NVMe uptime ổn định và ticket hỗ trợ kỹ thuật lẹ.',
        context: { entityType: 'service', categorySlug: 'vps-hosting' },
      },
      {
        label: 'real-estate-projects',
        comment:
          'Giao hàng tài liệu nhanh, dự án căn hộ có vị trí thuận tiện và pháp lý sổ hồng rõ ràng.',
        context: { entityType: 'place', categorySlug: 'real-estate-projects' },
      },
      {
        label: 'real-estate-projects (place vocabulary)',
        comment: 'Giao hàng nhanh, vị trí gần trung tâm, không gian thoáng và an ninh tốt.',
        context: { categorySlug: 'real-estate-projects' },
      },
      {
        label: 'real-estate-developers',
        comment: 'Giao hàng hợp đồng nhanh, chủ đầu tư cam kết bàn giao đúng tiến độ và minh bạch.',
        context: { entityType: 'organization', categorySlug: 'real-estate-developers' },
      },
      {
        label: 'real-estate-contractors',
        comment: 'Giao hàng vật tư nhanh, nhà thầu thi công kết cấu và chống thấm rất kỹ.',
        context: { entityType: 'organization', categorySlug: 'real-estate-contractors' },
      },
      {
        label: 'property-management',
        comment: 'Giao hàng thông báo nhanh, ban quản lý xử lý phản ánh cư dân nhiệt tình.',
        context: { entityType: 'organization', categorySlug: 'property-management' },
      },
      {
        label: 'chains',
        comment:
          'Giao hàng nhanh, các chi nhánh phục vụ đồng đều và chính sách bảo hành đổi trả minh bạch.',
        context: { entityType: 'organization', categorySlug: 'chains' },
      },
      {
        label: 'banks',
        comment:
          'Giao hàng thẻ nhanh, app ngân hàng số chuyển khoản 24/7 mượt và tổng đài CSKH hỗ trợ rõ ràng.',
        context: { entityType: 'organization', categorySlug: 'banks' },
      },
      {
        label: 'hosting-providers',
        comment:
          'Giao hàng hóa đơn nhanh, uptime datacenter Tier-3 ổn định và ticket hỗ trợ kỹ thuật phản hồi lẹ.',
        context: { entityType: 'organization', categorySlug: 'hosting-providers' },
      },
      {
        label: 'telecom-providers',
        comment:
          'Giao hàng thiết bị nhanh, tốc độ mạng cáp quang ổn định và tổng đài hỗ trợ bảo trì nhiệt tình.',
        context: { entityType: 'organization', categorySlug: 'telecom-providers' },
      },
    ];

    for (const tc of cases) {
      assert.equal(
        isShippingOnlyComment(tc.comment, tc.context),
        false,
        `${tc.label} substantive comment must not be flagged shipping-only`
      );
      assert.equal(
        isShippingOnlyComment(shippingOnlyText, tc.context),
        true,
        `${tc.label} courier-only comment must remain shipping-only`
      );

      const assessed = assessReview6Axes(
        { id: `rev-${tc.label}`, rating_star: 5, comment: tc.comment, author_name: 'Tester' },
        tc.context
      );
      assert.equal(assessed.breakdown.gate, 1, `${tc.label} gate must stay open`);
      assert.equal(assessed.breakdown.context, 1, `${tc.label} context must be 1`);
      assert.ok(assessed.breakdown.weight > 0, `${tc.label} weight must be positive`);
      assert.equal(
        assessed.aspects.camera,
        undefined,
        `${tc.label} must not emit spurious camera aspect`
      );
    }

    // Restaurant comment mentioning "nước cam" must not emit a camera aspect.
    const cafeAssessment = assessReview6Axes(
      {
        id: 'rev-cam',
        rating_star: 5,
        comment: 'Nước cam ép tươi ngon, không gian quán mát mẻ, giao hàng nhanh.',
        author_name: 'Linh',
      },
      { entityType: 'place', categorySlug: 'cafes' }
    );
    assert.equal(cafeAssessment.aspects.camera, undefined);
    assert.ok(cafeAssessment.aspects.domain);
    assert.ok(cafeAssessment.breakdown.weight > 0);

    // Non-phone products must not emit spurious battery/display/camera/audio aspects from substrings.
    assert.equal(
      isShippingOnlyComment('Giao hàng miễn phí, đóng gói cẩn thận.', {
        entityType: 'service',
        categorySlug: 'bank-savings',
      }),
      true
    );
    const washerAssessment = assessReview6Axes(
      {
        id: 'rev-wash-sub',
        rating_star: 5,
        comment: 'Giặt nước nóng sạch, loại này vắt êm.',
        author_name: 'Huy',
      },
      { entityType: 'product', categorySlug: 'washing-machines' }
    );
    assert.equal(washerAssessment.aspects.battery, undefined);
    assert.equal(washerAssessment.aspects.audio, undefined);
    assert.ok(washerAssessment.aspects.domain);

    const purifierAssessment = assessReview6Axes(
      {
        id: 'rev-purifier-sub',
        rating_star: 5,
        comment: 'Màng lọc HEPA tốt, lọc bụi mịn nhanh, giao hàng nhanh.',
        author_name: 'An',
      },
      { entityType: 'product', categorySlug: 'air-purifiers' }
    );
    assert.equal(purifierAssessment.aspects.display, undefined);
    assert.ok(purifierAssessment.aspects.domain);

    const fridgeAssessment = assessReview6Axes(
      {
        id: 'rev-fridge-sub',
        rating_star: 5,
        comment: 'Tủ lạnh để nước cam và rau củ rất tươi, ngăn đông rộng.',
        author_name: 'Vy',
      },
      { entityType: 'product', categorySlug: 'refrigerators' }
    );
    assert.equal(fridgeAssessment.aspects.camera, undefined);
    assert.ok(fridgeAssessment.aspects.domain);
  });

  it('injects category_slug into refineBatchWithAi userPrompt and generalizes systemPrompt', async () => {
    let capturedSystem = '';
    let capturedUser: Record<string, unknown> = {};

    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', chunk => {
          body += chunk;
        });
        req.on('end', () => {
          const payload = JSON.parse(body) as {
            messages: Array<{ role: string; content: string }>;
          };
          capturedSystem = payload.messages[0]?.content ?? '';
          capturedUser = JSON.parse(payload.messages[1]?.content ?? '{}') as Record<
            string,
            unknown
          >;
          const reviews = (capturedUser.reviews as Array<{ review_id: string }>) ?? [];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      reviews: reviews.map(r => ({
                        review_id: r.review_id,
                        flag_category: 'authentic',
                        verdict: 'authentic',
                        fake_probability: 0.05,
                        reason: 'Đánh giá thực tế từ cư dân.',
                      })),
                      pros: ['Pháp lý rõ ràng'],
                      cons: [],
                      ai_summary: 'Người mua ghi nhận pháp lý minh bạch và tiến độ tốt.',
                    }),
                  },
                },
              ],
            })
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      const analyzer = new AiReviewAnalyzer({
        provider: 'dos-ai',
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'qwen-3.6-27b',
      });
      await analyzer.analyzeReviews(
        [
          {
            id: 're-1',
            author_name: 'Nam',
            rating_star: 5,
            comment: 'Chủ đầu tư bàn giao căn hộ đúng tiến độ, hợp đồng minh bạch.',
          },
        ],
        {
          entityName: 'Vinhomes',
          entityType: 'organization',
          categorySlug: 'real-estate-developers',
          platform: 'rate',
        }
      );

      assert.equal(capturedUser.category_slug, 'real-estate-developers');
      assert.equal(capturedUser.entity_type, 'organization');
      assert.equal(capturedUser.platform, 'rate');
      assert.doesNotMatch(capturedSystem, /Shopee\/Lazada/i);
      assert.doesNotMatch(capturedSystem, /\bbattery\b/i);
      assert.match(capturedSystem, /category_slug/);
      assert.match(capturedSystem, /organization/);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('DOS/Rate#2108 review-ai-prompt v6-v8 exports, hints, and example alignment', () => {
  it('re-exports V1 through V8 and Real Estate criteria version constants', () => {
    assert.equal(RATING_CRITERIA_VERSION, 1);
    assert.equal(RATING_CRITERIA_V2_VERSION, 2);
    assert.equal(RATING_CRITERIA_V3_VERSION, 3);
    assert.equal(RATING_CRITERIA_V4_VERSION, 4);
    assert.equal(RATING_CRITERIA_V5_VERSION, 5);
    assert.equal(RATING_CRITERIA_V6_VERSION, 6);
    assert.equal(RATING_CRITERIA_V7_VERSION, 7);
    assert.equal(RATING_CRITERIA_V8_VERSION, 8);
    assert.equal(RATING_CRITERIA_REAL_ESTATE_VERSION, 8);
    assert.equal(getRatingCriteriaVersion('restaurants'), 8);
    assert.equal(getRatingCriteriaVersion('cameras'), 7);
  });

  it('provides criterion hints and valid checkReviewPoints examples across all 37 criteria categories', () => {
    assert.equal(RATING_CRITERIA_ALL_CATEGORIES.length, 37);

    for (const slug of RATING_CRITERIA_ALL_CATEGORIES) {
      const criteria = getRatingCriteria(slug);
      const prompt = reviewAiInstructions(slug);
      assert.doesNotMatch(prompt, /[\u2013\u2014]/, `${slug} prompt must have no dashes`);

      for (const crit of criteria) {
        const line = prompt.split('\n').find(l => l.startsWith(`- ${crit.key}:`));
        assert.ok(line, `${slug} missing criterion line for ${crit.key}`);
        assert.match(
          line,
          /\(.+\)/,
          `${slug} criterion "${crit.key}" must include a non-empty hint`
        );
      }

      const validKeys = new Set<string>(criteria.map(c => c.key));
      const exampleSection = prompt.slice(prompt.indexOf('Ví dụ'));
      const keysInExamples = [...exampleSection.matchAll(/"criterion_key":\s*"([^"]+)"/g)].map(
        m => m[1]!
      );
      assert.ok(keysInExamples.length >= 4, `${slug} must include example criterion keys`);
      for (const key of keysInExamples) {
        assert.ok(validKeys.has(key), `${slug} example used invalid criterion_key "${key}"`);
      }

      const examplePairs = [
        ...exampleSection.matchAll(
          /Review ref \d+: "([^"]+)"\nKết quả: (\{"ref": \d+, "points": \[[\s\S]*?\]\})/g
        ),
      ];
      assert.ok(examplePairs.length >= 3, `${slug} must have at least 3 parseable examples`);
      for (const [, reviewText, jsonText] of examplePairs) {
        const parsed = JSON.parse(jsonText!) as { points: unknown[] };
        const checked = checkReviewPoints(reviewText!, slug, parsed.points);
        assert.equal(
          checked.points.length,
          parsed.points.length,
          `${slug} example points must pass checkReviewPoints (rejected=${JSON.stringify(checked.rejected)})`
        );
      }
    }

    assert.match(reviewAiInstructions('restaurants'), /- price: .+\(/);
    assert.match(reviewAiInstructions('cafes'), /- price: .+\(/);
    assert.doesNotMatch(reviewAiInstructions('tablets'), /good phone/);
    assert.doesNotMatch(reviewAiInstructions('air-conditioners'), /"camera"|"battery"/);
    assert.doesNotMatch(reviewAiInstructions('hotels'), /"food_quality"|"ambiance"/);
    assert.match(reviewAiInstructions('real-estate-projects'), /review địa điểm/);
    assert.match(reviewAiInstructions('real-estate-developers'), /review tổ chức/);
    assert.match(reviewAiInstructions('bank-savings'), /review dịch vụ/);
  });
});

describe('DOS/Rate#2108 ArenaSpecSyncer category-aware spec group audit', () => {
  const makeGroups = (keys: readonly string[], categorySlug?: string): Record<string, unknown> => ({
    ...(categorySlug ? { category_slug: categorySlug } : {}),
    ...Object.fromEntries(keys.map(k => [k, { value: 'ok' }])),
  });

  it('audits incompleteSpecMasters and incompleteSpecItems against category-expected groups', async () => {
    const syncer = new ArenaSpecSyncer();
    const smartwatch9Groups = [
      'display',
      'hardware',
      'battery',
      'design',
      'cellular',
      'connectivity',
      'multimedia',
      'availability',
      'regulatory',
    ];
    const earbuds7Groups = [
      'multimedia',
      'battery',
      'connectivity',
      'hardware',
      'design',
      'availability',
      'regulatory',
    ];

    const masters = [
      {
        id: 'sw-ok',
        name: 'Watch Complete',
        model_key: 'apple:watch-10:46mm',
        specifications: makeGroups(smartwatch9Groups, 'smartwatches'),
      },
      {
        id: 'sw-bad',
        name: 'Watch Missing Battery',
        model_key: 'apple:watch-9:45mm',
        specifications: makeGroups(
          smartwatch9Groups.filter(g => g !== 'battery'),
          'smartwatches'
        ),
      },
      {
        id: 'eb-ok',
        name: 'Earbuds Complete',
        model_key: 'apple:airpods-pro-2:unknown',
        specifications: makeGroups(earbuds7Groups, 'earbuds'),
      },
      {
        id: 'tv-ok',
        name: 'Non-Device TV',
        model_key: 'samsung:du7000:unknown',
        specifications: makeGroups(['availability'], 'tvs'),
      },
      {
        id: 're-ok',
        name: 'Real Estate Org',
        model_key: 'coteccons:coteccons:unknown',
        specifications: makeGroups(['availability'], 'real-estate-contractors'),
      },
      {
        id: 'ph-bad',
        name: 'Phone Incomplete',
        model_key: 'xiaomi:15:256gb',
        specifications: makeGroups(['display', 'battery'], 'smartphones'),
      },
    ];

    const items = [
      {
        id: 'item-eb-ok',
        name: 'Earbuds Item Complete',
        item_key: 'sony:wf-1000xm5',
        specifications: makeGroups(earbuds7Groups, 'earbuds'),
      },
      {
        id: 'item-eb-bad',
        name: 'Earbuds Item Missing Multimedia',
        item_key: 'sony:wf-c700n',
        specifications: makeGroups(
          earbuds7Groups.filter(g => g !== 'multimedia'),
          'earbuds'
        ),
      },
      {
        id: 'item-ac-ok',
        name: 'AC Non-Device Item',
        item_key: 'daikin:ftkb25yvmv',
        specifications: makeGroups(['availability'], 'air-conditioners'),
      },
    ];

    const client = {
      from: (table: string) => ({
        select: () => ({
          order: () => ({
            range: (from: number) =>
              Promise.resolve({
                data: from > 0 ? [] : table === 'items' ? items : masters,
                error: null,
              }),
          }),
        }),
      }),
    };

    const report = await syncer.auditCatalogAgainstArenaRegistry(client as never);
    assert.deepEqual(report.incompleteSpecMasters, [
      {
        id: 'sw-bad',
        name: 'Watch Missing Battery',
        model_key: 'apple:watch-9:45mm',
        populatedGroups: 8,
      },
      {
        id: 'ph-bad',
        name: 'Phone Incomplete',
        model_key: 'xiaomi:15:256gb',
        populatedGroups: 2,
      },
    ]);
    assert.deepEqual(report.incompleteSpecItems, [
      {
        id: 'item-eb-bad',
        name: 'Earbuds Item Missing Multimedia',
        item_key: 'sony:wf-c700n',
        populatedGroups: 6,
      },
    ]);
  });
});

describe('DOS/Rate#2121 chains organization category parity in AiReviewAnalyzer', () => {
  it('preserves substantive chains reviews mentioning delivery while filtering courier-only comments', () => {
    const substantiveComments = [
      'Giao hàng nhanh, nhân viên tư vấn tại chi nhánh nhiệt tình và giá niêm yết minh bạch.',
      'Đóng gói kỹ, chính sách bảo hành đổi trả toàn hệ thống rõ ràng, hậu mãi chu đáo.',
      'Đi nhiều cơ sở thấy độ đồng đều tốt, không gian cửa hàng sạch sẽ, bãi xe thuận tiện.',
      'Đặt online giao tận nơi, thái độ nhân viên quầy thu ngân nhanh gọn, tích điểm hội viên tiện.',
      'Giao hàng nhanh, nhân viên chi nhánh tư vấn tốt.',
      'Fast delivery, wide branch network, transparent pricing, and helpful staff after-sales.',
      'Shipping took two days, consistent store experience across outlets and smooth refund policy.',
    ];
    const contexts: ShippingCommentContext[] = [
      { entityType: 'organization', categorySlug: 'chains' },
      { categorySlug: 'chains' },
      { entityType: 'organization' },
    ];

    for (const ctx of contexts) {
      for (const comment of substantiveComments) {
        assert.equal(
          isShippingOnlyComment(comment, ctx),
          false,
          `chains substantive comment should be kept for ${JSON.stringify(ctx)}: ${comment}`
        );
      }
    }

    const courierOnlyComments = [
      'Giao hàng miễn phí, đóng gói cẩn thận.',
      'Giao hàng nhanh, shipper thân thiện, đóng gói cẩn thận.',
      'Giao hàng chậm, đóng gói sơ sài làm hộp bị móp.',
      'Giao hàng nhanh, đánh giá 5 sao, đóng gói cẩn thận.',
      'Đóng gói kỹ, giá như giao nhanh hơn.',
      'Phí ship giá rẻ, giao hàng nhanh.',
      'Nhân viên giao hàng nhiệt tình, đóng gói kỹ.',
      'Kỹ thuật viên giao hàng nhanh, đóng gói cẩn thận.',
      'Shipper giao hàng thái độ tốt, bọc kỹ.',
      'Giao hàng nhanh, shipper tư vấn giờ nhận hàng.',
      'Dịch vụ giao hàng nhanh, shipper gọi trước khi giao.',
      'Phục vụ giao hàng tốt, bọc chống sốc cẩn thận.',
      'Đơn vị vận chuyển giao hàng lâu, giá ship cao.',
      'Shipping was fast and packaging was careful.',
      'Shipping staff was fast and packaging was careful.',
    ];

    const chainsContexts: ShippingCommentContext[] = [
      { entityType: 'organization', categorySlug: 'chains' },
      { categorySlug: 'chains' },
    ];
    for (const ctx of chainsContexts) {
      for (const comment of courierOnlyComments) {
        assert.equal(
          isShippingOnlyComment(comment, ctx),
          true,
          `chains courier-only comment must remain shipping-only for ${JSON.stringify(ctx)}: ${comment}`
        );
      }
    }

    for (const comment of [
      'Giao hàng miễn phí, đóng gói cẩn thận.',
      'Giao hàng nhanh, shipper thân thiện, đóng gói cẩn thận.',
      'Giao hàng nhanh, đánh giá 5 sao, đóng gói cẩn thận.',
      'Shipper giao hàng thái độ tốt, bọc kỹ.',
      'Shipping staff was fast and packaging was careful.',
    ]) {
      assert.equal(
        isShippingOnlyComment(comment, { entityType: 'organization' }),
        true,
        `organization fallback courier-only comment must remain shipping-only: ${comment}`
      );
    }
  });

  it('routes assessReview6Axes cleanly for chains without phone hardware aspect leakage', () => {
    const chainReviewWithTechWords = assessReview6Axes(
      {
        id: 'chain-1',
        rating_star: 5,
        comment:
          'Giao hàng nhanh, màn hình tra cứu giá tại showroom rõ nét, loa gọi số quầy thu ngân ổn, nhân viên tư vấn pin và cam kết bảo hành đổi trả rất kỹ.',
        author_name: 'Minh',
      },
      { categorySlug: 'chains' }
    );

    assert.equal(chainReviewWithTechWords.aspects.battery, undefined);
    assert.equal(chainReviewWithTechWords.aspects.display, undefined);
    assert.equal(chainReviewWithTechWords.aspects.camera, undefined);
    assert.equal(chainReviewWithTechWords.aspects.audio, undefined);
    assert.equal(chainReviewWithTechWords.aspects.performance, undefined);
    assert.equal(chainReviewWithTechWords.aspects.shipping?.routesTo, 'merchant');
    assert.equal(chainReviewWithTechWords.aspects.domain?.routesTo, 'product');
    assert.equal(chainReviewWithTechWords.breakdown.gate, 1);
    assert.equal(chainReviewWithTechWords.breakdown.context, 1);
    assert.ok(chainReviewWithTechWords.breakdown.weight > 0);

    const chainCourierOnly = assessReview6Axes(
      {
        id: 'chain-ship-only',
        rating_star: 5,
        comment: 'Giao hàng miễn phí, đóng gói cẩn thận.',
        author_name: 'Lan',
      },
      { entityType: 'organization', categorySlug: 'chains' }
    );

    assert.equal(chainCourierOnly.aspects.shipping?.routesTo, 'merchant');
    assert.equal(chainCourierOnly.aspects.domain, undefined);
    assert.equal(chainCourierOnly.breakdown.context, 0);
    assert.equal(chainCourierOnly.breakdown.weight, 0);
  });

  it('keeps courier-only chains reviews excluded and passes chains context in refineBatchWithAi', async () => {
    let capturedUser: Record<string, unknown> = {};

    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', chunk => {
          body += chunk;
        });
        req.on('end', () => {
          const payload = JSON.parse(body) as {
            messages: Array<{ role: string; content: string }>;
          };
          capturedUser = JSON.parse(payload.messages[1]?.content ?? '{}') as Record<
            string,
            unknown
          >;
          const reviews = (capturedUser.reviews as Array<{ review_id: string }>) ?? [];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      reviews: reviews.map(r => ({
                        review_id: r.review_id,
                        flag_category: 'authentic',
                        verdict: 'authentic',
                        fake_probability: 0.05,
                        reason: 'Đánh giá trải nghiệm chuỗi cửa hàng.',
                      })),
                      pros: ['Chi nhánh đồng đều, bảo hành minh bạch'],
                      cons: [],
                      ai_summary:
                        'Khách hàng đánh giá tốt chính sách đổi trả và thái độ nhân viên.',
                    }),
                  },
                },
              ],
            })
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      const analyzer = new AiReviewAnalyzer({
        provider: 'dos-ai',
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'qwen-3.6-27b',
      });
      const { results } = await analyzer.analyzeReviews(
        [
          {
            id: 'chain-keep',
            author_name: 'Hung',
            rating_star: 5,
            comment: 'Giao hàng nhanh, nhân viên chi nhánh tư vấn tốt và đổi trả dễ.',
          },
          {
            id: 'chain-drop',
            author_name: 'Hoa',
            rating_star: 5,
            comment: 'Giao hàng miễn phí, đóng gói cẩn thận.',
          },
        ],
        {
          entityName: 'The Gioi Di Dong',
          entityType: 'organization',
          categorySlug: 'chains',
          platform: 'rate',
        }
      );

      assert.equal(capturedUser.category_slug, 'chains');
      assert.equal(capturedUser.entity_type, 'organization');
      assert.equal(results[0]?.include_in_rating, true);
      assert.ok((results[0]?.helpfulness_weight ?? 0) > 0);
      assert.equal(results[1]?.include_in_rating, false);
      assert.equal(results[1]?.helpfulness_weight, 0);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('routes banks organization reviews cleanly without tech hardware aspect leakage', () => {
    assert.equal(
      isShippingOnlyComment(
        'Giao hàng thẻ nhanh, app ngân hàng số chuyển khoản 24/7 mượt và bảo mật OTP tốt.',
        { entityType: 'organization', categorySlug: 'banks' }
      ),
      false
    );
    assert.equal(
      isShippingOnlyComment('Giao hàng miễn phí, đóng gói cẩn thận.', {
        entityType: 'organization',
        categorySlug: 'banks',
      }),
      true
    );
    const bankReview = assessReview6Axes(
      {
        id: 'bank-1',
        rating_star: 5,
        comment:
          'Giao hàng thẻ nhanh, màn hình ATM rõ nét, pin điện thoại chạy app ngân hàng số rất mượt và bảo mật OTP tốt.',
        author_name: 'An',
      },
      { categorySlug: 'banks' }
    );
    assert.equal(bankReview.aspects.battery, undefined);
    assert.equal(bankReview.aspects.display, undefined);
    assert.equal(bankReview.aspects.camera, undefined);
    assert.equal(bankReview.aspects.domain?.routesTo, 'product');
    assert.equal(bankReview.breakdown.gate, 1);
    assert.equal(bankReview.breakdown.context, 1);
    assert.ok(bankReview.breakdown.weight > 0);
  });

  it('routes bank-branches place reviews cleanly without tech hardware aspect leakage', () => {
    assert.equal(
      isShippingOnlyComment(
        'Giao hàng nhanh, giao dịch viên tư vấn tận tình và có ATM 24/7 tiện rút tiền.',
        { entityType: 'place', categorySlug: 'bank-branches' }
      ),
      false
    );
    assert.equal(
      isShippingOnlyComment('Giao hàng miễn phí, đóng gói cẩn thận.', {
        entityType: 'place',
        categorySlug: 'bank-branches',
      }),
      true
    );
    const branchReview = assessReview6Axes(
      {
        id: 'branch-1',
        rating_star: 5,
        comment:
          'Giao hàng hồ sơ nhanh, màn hình lấy số tại quầy dễ nhìn, giao dịch viên hỗ trợ nhiệt tình và có máy CDM nộp tiền nhanh.',
        author_name: 'Minh',
      },
      { entityType: 'place', categorySlug: 'bank-branches' }
    );
    assert.equal(branchReview.aspects.battery, undefined);
    assert.equal(branchReview.aspects.display, undefined);
    assert.equal(branchReview.aspects.camera, undefined);
    assert.equal(branchReview.aspects.domain?.routesTo, 'product');
    assert.equal(branchReview.breakdown.gate, 1);
    assert.equal(branchReview.breakdown.context, 1);
    assert.ok(branchReview.breakdown.weight > 0);
  });

  it('routes hosting-providers and telecom-providers organization reviews cleanly without tech hardware aspect leakage', () => {
    assert.equal(
      isShippingOnlyComment(
        'Giao hàng hợp đồng nhanh, uptime Tier-3 ổn định và ticket hỗ trợ 24/7 rất lẹ.',
        { entityType: 'organization', categorySlug: 'hosting-providers' }
      ),
      false
    );
    assert.equal(
      isShippingOnlyComment(
        'Giao hàng modem nhanh, tốc độ cáp quang ổn định và phủ sóng 5G rộng khắp.',
        { entityType: 'organization', categorySlug: 'telecom-providers' }
      ),
      false
    );
    assert.equal(
      isShippingOnlyComment('Giao hàng miễn phí, đóng gói cẩn thận.', {
        entityType: 'organization',
        categorySlug: 'hosting-providers',
      }),
      true
    );
    const hostingReview = assessReview6Axes(
      {
        id: 'hosting-provider-1',
        rating_star: 5,
        comment:
          'Giao hàng hóa đơn nhanh, màn hình quản trị dễ dùng, uptime datacenter Tier-3 ổn định 99.9% và backup tự động yên tâm.',
        author_name: 'Huy',
      },
      { entityType: 'organization', categorySlug: 'hosting-providers' }
    );
    assert.equal(hostingReview.aspects.battery, undefined);
    assert.equal(hostingReview.aspects.display, undefined);
    assert.equal(hostingReview.aspects.camera, undefined);
    assert.equal(hostingReview.aspects.domain?.routesTo, 'product');
    assert.equal(hostingReview.breakdown.gate, 1);
    assert.equal(hostingReview.breakdown.context, 1);
    assert.ok(hostingReview.breakdown.weight > 0);

    const telecomReview = assessReview6Axes(
      {
        id: 'telecom-provider-1',
        rating_star: 5,
        comment:
          'Giao hàng SIM nhanh, pin modem dự phòng ổn, tốc độ mạng cáp quang và độ trễ latency rất thấp.',
        author_name: 'Linh',
      },
      { entityType: 'organization', categorySlug: 'telecom-providers' }
    );
    assert.equal(telecomReview.aspects.battery, undefined);
    assert.equal(telecomReview.aspects.display, undefined);
    assert.equal(telecomReview.aspects.camera, undefined);
    assert.equal(telecomReview.aspects.domain?.routesTo, 'product');
    assert.equal(telecomReview.breakdown.gate, 1);
    assert.equal(telecomReview.breakdown.context, 1);
    assert.ok(telecomReview.breakdown.weight > 0);
  });
});
