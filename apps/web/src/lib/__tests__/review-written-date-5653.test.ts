import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveReviewWrittenAt } from '../review-display';
import { buildVerifiedReviewJsonLdNodes } from '../seo';

const crawledAt = '2026-12-07T18:25:23Z';
const writtenAt = '2025-06-08T03:00:00Z';

describe('review written date (DOS/Rate#5653)', () => {
  it('prefers the source date for a dated crawled review', () => {
    const review = {
      origin: 'crawl',
      created_at: crawledAt,
      platform_created_at: writtenAt,
    };
    assert.equal(resolveReviewWrittenAt(review), writtenAt);
  });

  it('returns no date for an undated crawled review', () => {
    for (const platform_created_at of [undefined, null, 'not-a-date']) {
      assert.equal(
        resolveReviewWrittenAt({
          origin: 'crawl',
          created_at: crawledAt,
          platform_created_at,
        }),
        null
      );
    }
  });

  it('keeps created_at for a review written on Rate', () => {
    for (const origin of ['community', null]) {
      assert.equal(
        resolveReviewWrittenAt({ origin, created_at: crawledAt }),
        crawledAt
      );
    }
  });

  it('emits datePublished from the source date and omits it when unknown', () => {
    const base = {
      author_name: 'Lan',
      rating_star: 5,
      comment: 'Dùng tốt, đóng gói cẩn thận.',
      origin: 'crawl',
      created_at: crawledAt,
      include_in_rating: true,
      verdict: 'authentic',
    };
    const nodes = buildVerifiedReviewJsonLdNodes([
      { ...base, id: 'dated', platform_created_at: writtenAt },
      { ...base, id: 'undated', author_name: 'Minh' },
    ] as unknown as Parameters<typeof buildVerifiedReviewJsonLdNodes>[0]);
    assert.equal(nodes.length, 2);
    assert.equal(nodes[0]?.datePublished?.slice(0, 10), '2025-06-08');
    assert.equal('datePublished' in nodes[1]!, false);
  });
});
