import assert from 'node:assert/strict';
import type { AuthenticatedRateRequest } from '../request-auth';
import {
  buildEditCommunityReviewRpcArgs,
  buildReviewItemFromMutationRecord,
  submitCommunityReviewV2,
} from '../review-v2';

async function main() {
  console.warn('🧪 Server review-v2 prototype-key guards suite');

  // 1. buildReviewItemFromMutationRecord + v2StoredCriteria reject reserved keys and arrays.
  const maliciousStoredCriteria = JSON.parse(
    '{"__proto__":5,"constructor":4,"prototype":3,"sound":4.5,"battery":4}'
  ) as Record<string, unknown>;
  const maliciousPoints = JSON.parse(
    '{"__proto__":{"pros":["x"],"cons":[]},"constructor":{"pros":["y"],"cons":[]},"prototype":{"pros":["z"],"cons":[]},"arrayEntry":["bad"],"sound":{"pros":["Am thanh tot",123,""],"cons":["Hoi nho"]}}'
  ) as Record<string, { pros?: string[]; cons?: string[] }>;

  const reviewItem = buildReviewItemFromMutationRecord(
    {
      id: 'rev-1',
      author_name: 'Tester',
      rating_star: 4,
      comment: '',
      created_at: '2026-12-04T00:00:00Z',
      criteria_version: 7,
      criteria_ratings: maliciousStoredCriteria,
      verdict: 'Worth buying for clear sound.',
    },
    {
      isV2: true,
      pros: ['Am thanh ro'],
      cons: ['Pin trung binh'],
      criterionPoints: maliciousPoints,
    }
  );

  assert.equal(
    Object.getPrototypeOf(reviewItem.criteria_ratings),
    Object.prototype
  );
  assert.equal(
    Object.hasOwn(reviewItem.criteria_ratings, 'constructor'),
    false
  );
  assert.equal(Object.hasOwn(reviewItem.criteria_ratings, 'prototype'), false);
  assert.equal(Object.hasOwn(reviewItem.criteria_ratings, '__proto__'), false);
  assert.deepEqual(reviewItem.criteria_ratings, { sound: 4.5, battery: 4 });
  assert.deepEqual(reviewItem.writer_criterion_points, {
    sound: { pros: ['Am thanh tot'], cons: ['Hoi nho'] },
  });

  // Array criterionPoints input is ignored safely.
  const reviewWithArrayPoints = buildReviewItemFromMutationRecord(
    {
      id: 'rev-2',
      author_name: 'Tester',
      rating_star: 4,
      comment: '',
      created_at: '2026-12-04T00:00:00Z',
      criteria_version: 7,
      criteria_ratings: ['bad'],
      verdict: 'Solid overall.',
    },
    {
      isV2: true,
      criterionPoints: ['bad'] as unknown as Record<
        string,
        { pros?: string[]; cons?: string[] }
      >,
      includeEmptyCriterionPoints: true,
    }
  );
  assert.deepEqual(reviewWithArrayPoints.criteria_ratings, {});
  assert.deepEqual(reviewWithArrayPoints.writer_criterion_points, {});

  // 2. buildEditCommunityReviewRpcArgs filters reserved keys in v2 and v1.
  const v2EditArgs = buildEditCommunityReviewRpcArgs('rev-1', {
    mode: 'v2',
    criteriaRatings: JSON.parse(
      '{"__proto__":5,"constructor":4,"prototype":3,"sound":4,"bad":null}'
    ) as Record<string, number | null>,
    verdict: 'Updated verdict',
    pros: ['Good'],
    cons: ['Pricey'],
    criterionPoints: JSON.parse(
      '{"__proto__":{"pros":["x"],"cons":[]},"constructor":{"pros":["y"],"cons":[]},"prototype":{"pros":["z"],"cons":[]},"sound":{"pros":["Clear",99],"cons":[]}}'
    ) as Record<string, { pros?: string[]; cons?: string[] }>,
  });
  const v2Criteria = v2EditArgs.p_criteria_ratings as Record<string, unknown>;
  const v2Points = v2EditArgs.p_criterion_points as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(v2Criteria), Object.prototype);
  assert.equal(Object.hasOwn(v2Criteria, 'constructor'), false);
  assert.equal(Object.hasOwn(v2Criteria, 'prototype'), false);
  assert.deepEqual(v2Criteria, { sound: 4 });
  assert.equal(Object.hasOwn(v2Points, 'constructor'), false);
  assert.equal(Object.hasOwn(v2Points, 'prototype'), false);
  assert.deepEqual(v2Points, { sound: { pros: ['Clear'], cons: [] } });

  const v1EditArgs = buildEditCommunityReviewRpcArgs('rev-3', {
    mode: 'v1',
    ratingStar: 5,
    criteriaRatings: JSON.parse(
      '{"__proto__":5,"constructor":4,"prototype":3,"screen":5,"nan":null}'
    ) as Record<string, number>,
  });
  const v1Criteria = v1EditArgs.p_criteria_ratings as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(v1Criteria), Object.prototype);
  assert.equal(Object.hasOwn(v1Criteria, 'constructor'), false);
  assert.equal(Object.hasOwn(v1Criteria, 'prototype'), false);
  assert.deepEqual(v1Criteria, { screen: 5 });

  // 3. submitCommunityReviewV2 filters reserved keys and non-finite stars.
  let capturedRpcArgs: Record<string, unknown> | null = null;
  const mockRateClient = {
    rpc: async (_fn: string, args: Record<string, unknown>) => {
      capturedRpcArgs = args;
      return { data: { id: 'rev-new' }, error: null };
    },
  } as unknown as AuthenticatedRateRequest['rateClient'];

  const submitRes = await submitCommunityReviewV2(mockRateClient, {
    masterProductId: 'mp-1',
    authorName: 'Tester',
    variation: null,
    comment: null,
    ratingStar: 4.5,
    criteriaVersion: 7,
    criteriaRatings: {
      ...(JSON.parse(
        '{"__proto__":5,"constructor":4,"prototype":3,"sound":4.5}'
      ) as Record<string, number>),
      infinite: Number.POSITIVE_INFINITY,
      notNum: Number.NaN,
    },
    verdict: 'Great sound',
    pros: ['Clear vocals'],
    cons: ['Case scratches easily'],
    criterionPoints: JSON.parse(
      '{"__proto__":{"pros":["x"],"cons":[]},"constructor":{"pros":["y"],"cons":[]},"prototype":{"pros":["z"],"cons":[]},"sound":{"pros":["Balanced",null],"cons":["Slightly bright"]}}'
    ) as Record<string, { pros?: string[]; cons?: string[] }>,
  });

  assert.equal(submitRes.ok, true);
  assert.ok(capturedRpcArgs);
  const rpcCriteria = (capturedRpcArgs as Record<string, unknown>)
    .p_criteria_ratings as Record<string, unknown>;
  const rpcPoints = (capturedRpcArgs as Record<string, unknown>)
    .p_criterion_points as Record<string, unknown>;
  assert.equal(Object.hasOwn(rpcCriteria, '__proto__'), false);
  assert.equal(Object.hasOwn(rpcCriteria, 'constructor'), false);
  assert.equal(Object.hasOwn(rpcCriteria, 'prototype'), false);
  assert.deepEqual(rpcCriteria, { sound: 4.5 });
  assert.equal(Object.hasOwn(rpcPoints, '__proto__'), false);
  assert.equal(Object.hasOwn(rpcPoints, 'constructor'), false);
  assert.equal(Object.hasOwn(rpcPoints, 'prototype'), false);
  assert.deepEqual(rpcPoints, {
    sound: { pros: ['Balanced'], cons: ['Slightly bright'] },
  });

  console.warn('✅ Server review-v2 prototype-key guards suite passed');
}

main();
