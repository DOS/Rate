import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  evaluateReviewTrustAssessment,
  getMasterProductHref,
  isImageUrl,
  sanitizeAnPhatItemId,
  stripEcommerceNoiseTokens,
  stripTrailingReviewPunctuation,
} from '../rate-domain-core';

const baseReview = {
  rating_star: 5,
  comment: '',
  reviewer_type: 'user' as const,
  upvotes: 0,
  downvotes: 0,
  report_count: 0,
  flag_category: 'authentic' as const,
  verdict: 'authentic' as const,
  include_in_rating: true,
  signals: null,
};

function assertUnderMs(label: string, maxMs: number, fn: () => void): void {
  const start = performance.now();
  fn();
  const elapsed = performance.now() - start;
  assert.ok(
    elapsed < maxMs,
    `${label} exceeded ${maxMs} ms budget (took ${elapsed.toFixed(2)} ms)`
  );
}

// 1. Parity tests for evaluateReviewTrustAssessment trailing punctuation cleanup
{
  const shippingTrailingPunct = evaluateReviewTrustAssessment({
    ...baseReview,
    comment: 'Giao hàng nhanh... !! ',
  });
  assert.equal(shippingTrailingPunct.routesTo, 'merchant');
  assert.equal(
    shippingTrailingPunct.breakdown.explanationKind,
    'shipping_only'
  );

  const shippingTrailingCommas = evaluateReviewTrustAssessment({
    ...baseReview,
    comment: 'Đóng gói cẩn thận,,,   ',
  });
  assert.equal(shippingTrailingCommas.routesTo, 'merchant');
  assert.equal(
    shippingTrailingCommas.breakdown.explanationKind,
    'shipping_only'
  );

  const punctuationOnly = evaluateReviewTrustAssessment({
    ...baseReview,
    comment: '   ...,,,!!!   ',
  });
  assert.equal(punctuationOnly.routesTo, 'product');
  assert.notEqual(punctuationOnly.breakdown.explanationKind, 'shipping_only');

  const productWithPunct = evaluateReviewTrustAssessment({
    ...baseReview,
    comment: 'Pin dùng rất tốt...!',
  });
  assert.equal(productWithPunct.routesTo, 'product');

  assert.equal(
    stripTrailingReviewPunctuation('Giao hàng nhanh... !! '),
    'Giao hàng nhanh'
  );
  assert.equal(stripTrailingReviewPunctuation('   ...,,,!!!   '), '');
  assert.equal(stripTrailingReviewPunctuation('Pin tốt...!'), 'Pin tốt');
}

// 2. Parity tests for stripEcommerceNoiseTokens (VN/EN phrases & multi-delimiters)
{
  assert.equal(stripEcommerceNoiseTokens('điện thoại   chính hãng'), '');
  assert.equal(stripEcommerceNoiseTokens('---chính hãng---'), '---');
  assert.equal(stripEcommerceNoiseTokens('điện thoại---chính hãng'), '');
  assert.equal(
    stripEcommerceNoiseTokens('iPhone 16 Pro Max - Chính hãng VN/A'),
    'iPhone 16 Pro Max'
  );
  assert.equal(
    stripEcommerceNoiseTokens('Tai nghe Apple AirPods Pro 2, Chính hãng'),
    'Apple AirPods Pro 2'
  );
  assert.equal(
    stripEcommerceNoiseTokens('iPhone 16 Pro Max | Chính hãng'),
    'iPhone 16 Pro Max'
  );
  assert.equal(
    stripEcommerceNoiseTokens(
      '[Khuyến mãi] (VN/A) Smartphone Samsung Galaxy S25 Ultra mới 100% nguyên seal freeship'
    ),
    'Samsung Galaxy S25 Ultra'
  );
  assert.equal(
    stripEcommerceNoiseTokens(
      'Laptop Apple MacBook Air M3 trả góp 0% bảo hành 12 tháng hỏa tốc giá rẻ quốc tế fullbox'
    ),
    'Apple MacBook Air M3'
  );
  assert.equal(
    stripEcommerceNoiseTokens(
      'Tai nghe bluetooth không dây earbuds Sony chính hãng nhập khẩu'
    ),
    'Sony'
  );
  assert.equal(
    stripEcommerceNoiseTokens('Tai nghe có dây Sony MDR-EX15AP'),
    'Tai nghe có dây Sony MDR-EX15AP'
  );
  assert.equal(
    stripEcommerceNoiseTokens('Tablet iPad Air M2 smartwatch Garmin'),
    'iPad Air M2 Garmin'
  );
}

// 3. Parity tests for URL & slug helpers hardened against ReDoS
{
  assert.equal(isImageUrl('https://cdn.example.com/a/b.jpg?w=400#top'), true);
  assert.equal(isImageUrl('https://cdn.example.com'), true);
  assert.equal(isImageUrl('https://cdn.example.com/bad url.jpg'), false);

  assert.equal(
    getMasterProductHref({ slug: '///iphone-16-pro///' }),
    '/smartphones/iphone-16-pro'
  );
  assert.equal(
    sanitizeAnPhatItemId('///apple-ipad-11-inch///'),
    'ap-apple-ipad-11-inch'
  );
  const longWithTrailingSeparators = `${'a'.repeat(112)}---___-${'b'.repeat(40)}`;
  const sanitizedLong = sanitizeAnPhatItemId(longWithTrailingSeparators);
  assert.ok(sanitizedLong.startsWith(`ap-${'a'.repeat(112)}-`));
  assert.ok(!sanitizedLong.includes('---'));
}

// 4. Adversarial 50,000-char linear-time timing tests (< 50 ms)
{
  const N = 50_000;
  const BUDGET_MS = 50;

  // Benchmark rate-domain-core's trailing punctuation cleanup directly;
  // evaluateReviewTrustAssessment also calls reviewDepth from @repo/shared-data
  // which is outside rate-domain-core.ts scope.
  assertUnderMs('stripTrailingReviewPunctuation spaces', BUDGET_MS, () => {
    const input = `a${' '.repeat(N)}x`;
    assert.equal(stripTrailingReviewPunctuation(input), input);
  });

  assertUnderMs('stripTrailingReviewPunctuation commas', BUDGET_MS, () => {
    const input = `a${','.repeat(N)}x`;
    assert.equal(stripTrailingReviewPunctuation(input), input);
  });

  assertUnderMs(
    'stripTrailingReviewPunctuation dots and bangs',
    BUDGET_MS,
    () => {
      const input = `a${'.!'.repeat(N / 2)}x`;
      assert.equal(stripTrailingReviewPunctuation(input), input);
    }
  );

  assertUnderMs(
    'stripTrailingReviewPunctuation trailing suffix',
    BUDGET_MS,
    () => {
      assert.equal(
        stripTrailingReviewPunctuation(`Giao hàng nhanh${' '.repeat(N)}...!!`),
        'Giao hàng nhanh'
      );
    }
  );

  assertUnderMs('stripEcommerceNoiseTokens spaces', BUDGET_MS, () => {
    assert.equal(stripEcommerceNoiseTokens(' '.repeat(N)), '');
  });

  assertUnderMs('stripEcommerceNoiseTokens pipes', BUDGET_MS, () => {
    assert.equal(stripEcommerceNoiseTokens('|'.repeat(N)), '|'.repeat(N));
  });

  assertUnderMs('stripEcommerceNoiseTokens brackets', BUDGET_MS, () => {
    assert.equal(stripEcommerceNoiseTokens('['.repeat(N)), '['.repeat(N));
  });

  assertUnderMs('stripEcommerceNoiseTokens parens', BUDGET_MS, () => {
    assert.equal(stripEcommerceNoiseTokens('('.repeat(N)), '('.repeat(N));
  });

  assertUnderMs('stripEcommerceNoiseTokens keyword + spaces', BUDGET_MS, () => {
    const out = stripEcommerceNoiseTokens(`giao${' '.repeat(N)}x`);
    assert.equal(out, 'giao x');
  });

  assertUnderMs('isImageUrl adversarial host + space', BUDGET_MS, () => {
    assert.equal(isImageUrl(`https://${'a'.repeat(N)} `), false);
  });

  assertUnderMs('getMasterProductHref adversarial slashes', BUDGET_MS, () => {
    assert.equal(
      getMasterProductHref({ slug: `a${'/'.repeat(N)}x` }),
      '/smartphones'
    );
  });

  assertUnderMs('sanitizeAnPhatItemId adversarial slashes', BUDGET_MS, () => {
    const out = sanitizeAnPhatItemId(`a${'/'.repeat(N)}x`);
    assert.ok(out.startsWith('ap-a'));
  });

  assertUnderMs('sanitizeAnPhatItemId adversarial hyphens', BUDGET_MS, () => {
    const out = sanitizeAnPhatItemId(`a${'-'.repeat(N)}x`);
    assert.ok(out.startsWith('ap-a-'));
  });
}

console.log(
  'rate-domain-core-redos: parity and 50k adversarial timing tests passed'
);
