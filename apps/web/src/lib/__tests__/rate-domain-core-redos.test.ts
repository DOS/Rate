import assert from 'node:assert/strict';
import {
  evaluateReviewTrustAssessment,
  getMasterProductHref,
  isImageUrl,
  sanitizeAnPhatItemId,
  stripEcommerceNoiseTokens,
  stripTrailingReviewPunctuation,
} from '../rate-domain-core';
import { assertLinearTime } from './timing';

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

// 4. Adversarial 50,000-char linear-time tests (growth ratio, DOS/Rate#3117)
{
  const N = 50_000;

  // Benchmark rate-domain-core's trailing punctuation cleanup directly;
  // evaluateReviewTrustAssessment also calls reviewDepth from @repo/shared-data
  // which is outside rate-domain-core.ts scope.
  assertLinearTime(
    'stripTrailingReviewPunctuation spaces',
    (count) => {
      const input = `a${' '.repeat(count)}x`;
      return () => assert.equal(stripTrailingReviewPunctuation(input), input);
    },
    N
  );

  assertLinearTime(
    'stripTrailingReviewPunctuation commas',
    (count) => {
      const input = `a${','.repeat(count)}x`;
      return () => assert.equal(stripTrailingReviewPunctuation(input), input);
    },
    N
  );

  assertLinearTime(
    'stripTrailingReviewPunctuation dots and bangs',
    (count) => {
      const input = `a${'.!'.repeat(count / 2)}x`;
      return () => assert.equal(stripTrailingReviewPunctuation(input), input);
    },
    N
  );

  assertLinearTime(
    'stripTrailingReviewPunctuation trailing suffix',
    (count) => {
      const input = `Giao hàng nhanh${' '.repeat(count)}...!!`;
      return () =>
        assert.equal(stripTrailingReviewPunctuation(input), 'Giao hàng nhanh');
    },
    N
  );

  assertLinearTime(
    'stripEcommerceNoiseTokens spaces',
    (count) => {
      const input = ' '.repeat(count);
      return () => assert.equal(stripEcommerceNoiseTokens(input), '');
    },
    N
  );

  assertLinearTime(
    'stripEcommerceNoiseTokens pipes',
    (count) => {
      const input = '|'.repeat(count);
      return () => assert.equal(stripEcommerceNoiseTokens(input), input);
    },
    N
  );

  assertLinearTime(
    'stripEcommerceNoiseTokens brackets',
    (count) => {
      const input = '['.repeat(count);
      return () => assert.equal(stripEcommerceNoiseTokens(input), input);
    },
    N
  );

  assertLinearTime(
    'stripEcommerceNoiseTokens parens',
    (count) => {
      const input = '('.repeat(count);
      return () => assert.equal(stripEcommerceNoiseTokens(input), input);
    },
    N
  );

  assertLinearTime(
    'stripEcommerceNoiseTokens keyword + spaces',
    (count) => {
      const input = `giao${' '.repeat(count)}x`;
      return () => assert.equal(stripEcommerceNoiseTokens(input), 'giao x');
    },
    N
  );

  assertLinearTime(
    'isImageUrl adversarial host + space',
    (count) => {
      const input = `https://${'a'.repeat(count)} `;
      return () => assert.equal(isImageUrl(input), false);
    },
    N
  );

  assertLinearTime(
    'getMasterProductHref adversarial slashes',
    (count) => {
      const slug = `a${'/'.repeat(count)}x`;
      return () => assert.equal(getMasterProductHref({ slug }), '/smartphones');
    },
    N
  );

  assertLinearTime(
    'sanitizeAnPhatItemId adversarial slashes',
    (count) => {
      const input = `a${'/'.repeat(count)}x`;
      return () => assert.ok(sanitizeAnPhatItemId(input).startsWith('ap-a'));
    },
    N
  );

  assertLinearTime(
    'sanitizeAnPhatItemId adversarial hyphens',
    (count) => {
      const input = `a${'-'.repeat(count)}x`;
      return () => assert.ok(sanitizeAnPhatItemId(input).startsWith('ap-a-'));
    },
    N
  );
}

console.log(
  'rate-domain-core-redos: parity and 50k adversarial growth-ratio tests passed'
);
