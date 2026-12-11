import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeCommunitySocialUrl,
  parseProductSocialSummaryRow,
} from '../social-signals';

test('normalizeCommunitySocialUrl canonicalizes YouTube and blocks SSRF / unknown hosts', () => {
  const yt = normalizeCommunitySocialUrl(
    'https://youtu.be/dQw4w9WgXcQ?si=123&utm_source=fb'
  );
  assert.deepEqual(yt, {
    canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    sourcePlatform: 'youtube',
  });

  const voz = normalizeCommunitySocialUrl(
    'https://voz.vn/t/danh-gia-may.12345/?utm_medium=share'
  );
  assert.deepEqual(voz, {
    canonicalUrl: 'https://voz.vn/t/danh-gia-may.12345',
    sourcePlatform: 'voz',
  });

  assert.equal(normalizeCommunitySocialUrl('http://youtube.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(normalizeCommunitySocialUrl('https://localhost/admin'), null);
  assert.equal(normalizeCommunitySocialUrl('https://127.0.0.1/internal'), null);
  assert.equal(normalizeCommunitySocialUrl('https://evil.example/post/1'), null);
  assert.equal(normalizeCommunitySocialUrl('https://user:pass@voz.vn/t/1'), null);
});

test('parseProductSocialSummaryRow enforces >= 3 sources for recurring warnings and sanitizes fields', () => {
  const parsed = parseProductSocialSummaryRow({
    master_product_id: '11111111-1111-4111-8111-111111111111',
    social_review_count: 4,
    social_rating_weighted: 4.15,
    social_weight_total: 2.35,
    source_breakdown: { youtube: 3, voz: 1, invalid: 5 },
    criteria_averages: { battery: 4.4, bad: 99 },
    top_highlights: [
      {
        source_platform: 'youtube',
        source_kind: 'video_comment',
        sentiment: 'mixed',
        ai_rating_5: 4.2,
        ai_summary: 'Pin ổn định sau 6 tháng.',
        canonical_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      },
      {
        source_platform: 'youtube',
        source_kind: 'video_comment',
        sentiment: 'con',
        ai_rating_5: 2.0,
        ai_summary: 'Unsafe link dropped',
        canonical_url: 'javascript:alert(1)',
      },
    ],
    recurring_warnings: [
      { tag: 'overheating', count: 3 },
      { tag: 'one_off_complaint', count: 2 },
    ],
  });

  assert.ok(parsed);
  assert.equal(parsed.social_review_count, 4);
  assert.equal(parsed.social_rating_weighted, 4.15);
  assert.deepEqual(parsed.source_breakdown, { youtube: 3, voz: 1 });
  assert.deepEqual(parsed.criteria_averages, { battery: 4.4 });
  assert.equal(parsed.top_highlights.length, 1);
  assert.deepEqual(parsed.recurring_warnings, [{ tag: 'overheating', count: 3 }]);
});
