import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import type { ReviewItem } from '@/lib/rate-domain';
import {
  MAX_STORED_VOTES,
  deleteOwnRecordKey,
  getOwnRecordValue,
  isSafeRecordKey,
  parseStoredLocalReviews,
  parseStoredUserVotes,
} from '../review-client-storage';

function makeValidReview(overrides: Partial<ReviewItem> = {}): ReviewItem {
  return {
    id: 'rev-1',
    author_name: 'Nguyen Van A',
    rating_star: 5,
    comment: 'Pin trau, man hinh dep va muot.',
    variation: '256GB Titan',
    created_at: '2026-10-20T08:30:00.000Z',
    origin: 'community',
    reviewer_type: 'user',
    upvotes: 3,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.25,
    include_in_rating: true,
    criteria_ratings: {
      screen: 5,
      battery: 5,
      performance: 4,
    },
    criteria_version: 2,
    verdict: 'authentic',
    fake_probability: 0.04,
    flag_category: 'authentic',
    reason: null,
    signals: { source: 'rate_community_jreviews', criteria_count: 3 },
    writer_verdict: 'Worth upgrading for battery life.',
    writer_pros: ['Bright OLED display', 'All-day battery'],
    writer_cons: ['Slow base charging'],
    writer_criterion_points: {
      battery: { pros: ['Lasts 8 hours SOT'], cons: [] },
    },
    ...overrides,
  };
}

describe('isSafeRecordKey', () => {
  test('rejects prototype-polluting and empty keys', () => {
    assert.equal(isSafeRecordKey(''), false);
    assert.equal(isSafeRecordKey('__proto__'), false);
    assert.equal(isSafeRecordKey('constructor'), false);
    assert.equal(isSafeRecordKey('prototype'), false);
    assert.equal(isSafeRecordKey('rev-123'), true);
    assert.equal(isSafeRecordKey('toString'), true);
  });
});

describe('getOwnRecordValue and deleteOwnRecordKey', () => {
  test('ignores Object.prototype keys and returns undefined or unchanged record', () => {
    const votes: Record<string, string> = { 'rev-1': 'up' };

    assert.equal(getOwnRecordValue(votes, 'rev-1'), 'up');
    assert.equal(getOwnRecordValue(votes, 'toString'), undefined);
    assert.equal(getOwnRecordValue(votes, 'constructor'), undefined);
    assert.equal(getOwnRecordValue(votes, 'valueOf'), undefined);
    assert.equal(getOwnRecordValue(votes, 'hasOwnProperty'), undefined);
    assert.equal(getOwnRecordValue(votes, '__proto__'), undefined);

    assert.equal(deleteOwnRecordKey(votes, 'toString'), votes);
    assert.equal(deleteOwnRecordKey(votes, 'constructor'), votes);
    assert.equal(deleteOwnRecordKey(votes, 'valueOf'), votes);
    assert.equal(deleteOwnRecordKey(votes, 'hasOwnProperty'), votes);
    assert.equal(deleteOwnRecordKey(votes, '__proto__'), votes);
    assert.equal(deleteOwnRecordKey(votes, 'missing'), votes);

    const deleted = deleteOwnRecordKey(votes, 'rev-1');
    assert.notEqual(deleted, votes);
    assert.deepEqual(deleted, {});
    assert.deepEqual(votes, { 'rev-1': 'up' });
  });
});

describe('parseStoredUserVotes', () => {
  test('returns empty object on null, corrupted JSON, or non-plain-object roots', () => {
    assert.deepEqual(parseStoredUserVotes(null), {});
    assert.deepEqual(parseStoredUserVotes(''), {});
    assert.deepEqual(parseStoredUserVotes('{bad json'), {});
    assert.deepEqual(parseStoredUserVotes('["up", "down"]'), {});
    assert.deepEqual(parseStoredUserVotes('"up"'), {});
    assert.deepEqual(parseStoredUserVotes('123'), {});
    assert.deepEqual(parseStoredUserVotes('null'), {});
  });

  test('drops prototype-polluting keys and invalid vote values while keeping valid entries', () => {
    const raw =
      '{"__proto__":"up","constructor":"down","prototype":"report","":"up","rev-1":"up","rev-2":"down","rev-3":"report","rev-bad":"spam","rev-num":1}';
    const parsed = parseStoredUserVotes(raw);

    assert.deepEqual(parsed, {
      'rev-1': 'up',
      'rev-2': 'down',
      'rev-3': 'report',
    });
    assert.equal(Object.hasOwn(parsed, '__proto__'), false);
    assert.equal(Object.hasOwn(parsed, 'constructor'), false);
    assert.equal(Object.hasOwn(parsed, 'prototype'), false);
    assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  });

  test('enforces MAX_STORED_VOTES cap', () => {
    const entries: Record<string, string> = {};
    for (let i = 0; i < MAX_STORED_VOTES + 25; i += 1) {
      entries[`rev-${i}`] =
        i % 3 === 0 ? 'up' : i % 3 === 1 ? 'down' : 'report';
    }
    const parsed = parseStoredUserVotes(JSON.stringify(entries));
    assert.equal(Object.keys(parsed).length, MAX_STORED_VOTES);
    assert.equal(parsed['rev-0'], 'up');
    assert.equal(parsed[`rev-${MAX_STORED_VOTES}`], undefined);
  });
});

describe('parseStoredLocalReviews', () => {
  test('returns empty array on null, corrupted JSON, or non-array roots', () => {
    assert.deepEqual(parseStoredLocalReviews(null), []);
    assert.deepEqual(parseStoredLocalReviews(''), []);
    assert.deepEqual(parseStoredLocalReviews('{not-json'), []);
    assert.deepEqual(parseStoredLocalReviews('{"id":"rev-1"}'), []);
    assert.deepEqual(parseStoredLocalReviews('null'), []);
    assert.deepEqual(parseStoredLocalReviews('42'), []);
  });

  test('filters malformed items and preserves realistic cached ReviewItem objects', () => {
    const validOne = makeValidReview({ id: '  rev-valid-1  ' });
    const validTwo = makeValidReview({
      id: 'rev-valid-2',
      verdict: 'unanalyzed',
      include_in_rating: false,
      helpfulness_weight: 0,
      rating_exact: 4.5,
      edited_at: '2026-10-21T09:00:00.000Z',
      seller_reply: 'Thank you for your feedback.',
      seller_reply_at: '2026-10-22T10:00:00.000Z',
      value_tier: 'excellent',
      images: ['https://down-vn.img.susercontent.com/file/abc.jpg'],
    });

    const raw = JSON.stringify([
      null,
      [],
      'str',
      { id: 123, author_name: 'A', comment: 'Hi', rating_star: 5 },
      { id: '   ', author_name: 'A', comment: 'Hi', rating_star: 5 },
      { id: '__proto__', author_name: 'A', comment: 'Hi', rating_star: 5 },
      { id: 'constructor', author_name: 'A', comment: 'Hi', rating_star: 5 },
      { id: 'missing-comment', author_name: 'A', rating_star: 5 },
      { id: 'missing-author', comment: 'Hi', rating_star: 5 },
      {
        id: 'bad-rating-str',
        author_name: 'A',
        comment: 'Hi',
        rating_star: '5',
      },
      { id: 'out-of-range', author_name: 'A', comment: 'Hi', rating_star: 9 },
      validOne,
      validTwo,
    ]);

    const parsed = parseStoredLocalReviews(raw);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.id, 'rev-valid-1');
    assert.deepEqual(parsed[0]?.criteria_ratings, {
      screen: 5,
      battery: 5,
      performance: 4,
    });
    assert.equal(parsed[0]?.verdict, 'authentic');
    assert.deepEqual(parsed[0]?.writer_pros, [
      'Bright OLED display',
      'All-day battery',
    ]);
    assert.deepEqual(parsed[0]?.writer_criterion_points, {
      battery: { pros: ['Lasts 8 hours SOT'], cons: [] },
    });

    assert.equal(parsed[1]?.id, 'rev-valid-2');
    assert.equal(parsed[1]?.rating_exact, 4.5);
    assert.equal(parsed[1]?.value_tier, 'excellent');
    assert.equal(parsed[1]?.edited_at, '2026-10-21T09:00:00.000Z');
    assert.equal(parsed[1]?.seller_reply, 'Thank you for your feedback.');
  });

  test('omits corrupt trust_assessment so JReviewsSection falls back to evaluateReviewTrustAssessment, while preserving valid trust_assessment', () => {
    const validAssessment: NonNullable<ReviewItem['trust_assessment']> = {
      authenticity: 'genuine',
      independence: 'organic',
      depth: 'detailed',
      routesTo: 'product',
      sponsorshipBadgeVi: null,
      wilsonScore: 0.75,
      breakdown: {
        gate: 1,
        authenticity: 1,
        independence: 1,
        depth: 1.2,
        reviewer: 1,
        context: 1,
        community: 1,
        base_weight: 1.2,
        weight: 1.2,
        explanationKind: 'formula',
        explanationVi: 'A=1 · B=1 -> 1.20x',
      },
    };

    const raw = JSON.stringify([
      makeValidReview({
        id: 'empty-trust',
        trust_assessment: {} as unknown as ReviewItem['trust_assessment'],
      }),
      makeValidReview({
        id: 'bad-breakdown-trust',
        trust_assessment: {
          ...validAssessment,
          breakdown: { gate: 1, weight: 'bad' },
        } as unknown as ReviewItem['trust_assessment'],
      }),
      makeValidReview({
        id: 'bad-independence-trust',
        trust_assessment: {
          ...validAssessment,
          independence: '__proto__',
        } as unknown as ReviewItem['trust_assessment'],
      }),
      makeValidReview({
        id: 'valid-trust',
        trust_assessment: validAssessment,
      }),
    ]);

    const parsed = parseStoredLocalReviews(raw);
    assert.equal(parsed.length, 4);
    assert.equal(parsed[0]?.trust_assessment, undefined);
    assert.equal(parsed[1]?.trust_assessment, undefined);
    assert.equal(parsed[2]?.trust_assessment, undefined);
    assert.deepEqual(parsed[3]?.trust_assessment, validAssessment);
  });

  test('drops items with NaN or Infinity rating_star and sanitizes corrupted counts', () => {
    const raw =
      '[{"id":"nan-item","author_name":"A","comment":"ok","rating_star":null},{"id":"safe-counts","author_name":"B","comment":"good","rating_star":4,"upvotes":"bad","downvotes":-5,"report_count":null,"helpfulness_weight":-1,"criteria_ratings":{"__proto__":5,"screen":4}}]';
    const parsed = parseStoredLocalReviews(raw);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.id, 'safe-counts');
    assert.equal(parsed[0]?.upvotes, 0);
    assert.equal(parsed[0]?.downvotes, 0);
    assert.equal(parsed[0]?.report_count, 0);
    assert.equal(parsed[0]?.helpfulness_weight, 0);
    assert.deepEqual(parsed[0]?.criteria_ratings, { screen: 4 });
  });

  test('deduplicates by id and enforces maxItems cap', () => {
    const raw = JSON.stringify([
      makeValidReview({ id: 'rev-1', comment: 'First copy' }),
      makeValidReview({ id: 'rev-1', comment: 'Duplicate copy' }),
      makeValidReview({ id: 'rev-2', comment: 'Second review' }),
      makeValidReview({ id: 'rev-3', comment: 'Third review' }),
    ]);

    const parsed = parseStoredLocalReviews(raw, 2);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.id, 'rev-1');
    assert.equal(parsed[0]?.comment, 'First copy');
    assert.equal(parsed[1]?.id, 'rev-2');
  });
});

describe('JReviewsSection storage & record guard wiring', () => {
  test('uses review-client-storage helpers and isolates storage hydration try/catch blocks', () => {
    const src = readFileSync(
      new URL('../JReviewsSection.tsx', import.meta.url),
      'utf8'
    );
    assert.match(src, /parseStoredUserVotes/);
    assert.match(src, /parseStoredLocalReviews/);
    assert.match(src, /getOwnRecordValue/);
    assert.match(src, /deleteOwnRecordKey/);
    assert.match(src, /isSafeRecordKey/);
    assert.equal(
      src.includes("window.localStorage.getItem(cacheKey) || '[]'"),
      false
    );
    assert.equal(src.includes('!(key in prev)'), false);
    assert.equal(src.includes('!(idLower in prev)'), false);
  });
});
