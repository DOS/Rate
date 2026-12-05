import assert from 'node:assert/strict';
import type { AuthenticatedRateRequest } from '../request-auth';
import {
  V2Lines,
  asNumber,
  buildEditCommunityReviewRpcArgs,
  buildReviewItemFromMutationRecord,
  buildReviewV2Submission,
  oneLine,
  reviewV2FieldFromRpcDetail,
  sanitizeLegacyCriteria,
  stripControls,
  submitCommunityReviewV2,
  toReviewItem,
} from '../review-v2';

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayProps: Record<number, unknown>,
  fn: () => void | Promise<void>
): Promise<void> {
  const objKeys = Object.keys(objectProps);
  const arrKeys = Object.keys(arrayProps);
  for (const key of objKeys) {
    Object.defineProperty(Object.prototype, key, {
      value: objectProps[key],
      configurable: true,
      writable: true,
    });
  }
  for (const key of arrKeys) {
    Object.defineProperty(Array.prototype, key, {
      value: arrayProps[Number(key)],
      configurable: true,
      writable: true,
    });
  }
  try {
    await fn();
  } finally {
    for (const key of objKeys) {
      Reflect.deleteProperty(Object.prototype, key);
    }
    for (const key of arrKeys) {
      Reflect.deleteProperty(Array.prototype, key);
    }
  }
}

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

  // 4. stripControls, oneLine, asNumber, V2Lines, and reviewV2FieldFromRpcDetail guards.
  assert.equal(stripControls(null), '');
  assert.equal(stripControls(123), '');
  assert.equal(stripControls('  hello\x00\r\nworld\x07  '), 'hello\nworld');
  assert.equal(oneLine(undefined), '');
  assert.equal(oneLine({ toString: () => 'bad' }), '');
  assert.equal(oneLine('  line1\r\n\tline2  '), 'line1 line2');
  assert.deepEqual(V2Lines.parse(['  ok\nline  ']), ['ok line']);

  const nullProtoValue = Object.create(null) as unknown;
  const throwingToStringValue = {
    toString() {
      throw new Error('toString exploded');
    },
  };
  assert.equal(asNumber(nullProtoValue, 7), 7);
  assert.equal(asNumber(throwingToStringValue, 7), 7);
  assert.equal(asNumber(' 4.5 ', 0), 4.5);

  assert.equal(reviewV2FieldFromRpcDetail('verdict\u0000'), null);
  assert.equal(reviewV2FieldFromRpcDetail('pros.0\n'), null);
  assert.equal(reviewV2FieldFromRpcDetail('criteria.battery\x07'), null);
  assert.equal(reviewV2FieldFromRpcDetail(42), null);
  assert.equal(
    reviewV2FieldFromRpcDetail('criteria.battery'),
    'criterion.battery'
  );

  // 5. sanitizeLegacyCriteria blocks Object.prototype pollution, throwing getters, unsafe keys, and non-plain objects.
  await withPollutedPrototypes(
    {
      screen: 5,
      camera: 5,
      battery: 5,
      value: 5,
    },
    {},
    () => {
      assert.deepEqual(sanitizeLegacyCriteria({ performance: 4.26 }), {
        performance: 4.3,
      });
      assert.deepEqual(
        sanitizeLegacyCriteria(
          new Date() as unknown as Record<string, unknown>
        ),
        {}
      );
      assert.deepEqual(
        sanitizeLegacyCriteria(new Map() as unknown as Record<string, unknown>),
        {}
      );
      assert.deepEqual(
        sanitizeLegacyCriteria(null as unknown as Record<string, unknown>),
        {}
      );
      assert.deepEqual(
        sanitizeLegacyCriteria('bad' as unknown as Record<string, unknown>),
        {}
      );

      const throwingCriteria: Record<string, unknown> = { screen: 4 };
      Object.defineProperty(
        throwingCriteria,
        'battery',
        Object.assign(Object.create(null), {
          enumerable: true,
          get() {
            throw new Error('getter exploded');
          },
        }) as PropertyDescriptor
      );
      assert.deepEqual(sanitizeLegacyCriteria(throwingCriteria), { screen: 4 });

      const unsafeCriteria = JSON.parse(
        '{"__proto__":5,"constructor":5,"prototype":5,"toString":5,"valueOf":5,"hasOwnProperty":5,"camera":3.5}'
      ) as Record<string, unknown>;
      const sanitized = sanitizeLegacyCriteria(unsafeCriteria);
      assert.deepEqual(sanitized, { camera: 3.5 });
      assert.equal(Object.hasOwn(sanitized, 'toString'), false);
      assert.equal(Object.hasOwn(sanitized, 'valueOf'), false);
      assert.equal(Object.hasOwn(sanitized, 'hasOwnProperty'), false);
    }
  );

  // 6. toReviewItem and buildReviewItemFromMutationRecord resist prototype pollution, sparse arrays, non-plain inputs, and throwing getters.
  await withPollutedPrototypes(
    {
      rating_star: 5,
      rating_exact: 5,
      reviewer_type: 'expert',
      include_in_rating: true,
      verdict: 'authentic',
      flag_category: 'authentic',
      author_name: 'Spoofed Expert',
      edited_at: '2026-12-05T00:00:00Z',
      seller_reply: 'Fake official reply',
      seller_reply_at: '2026-12-05T01:00:00Z',
      helpfulness_weight: 10,
      criteria_version: 99,
      isV2: true,
      pros: ['Polluted pro'],
      cons: ['Polluted con'],
    },
    {
      0: 'https://salt.tikicdn.com/polluted-photo.jpg',
      1: 'Polluted sparse line',
    },
    () => {
      const sparseImages: string[] = [];
      sparseImages[2] = 'https://down-vn.img.susercontent.com/valid.jpg';

      const throwingRow: Record<string, unknown> = {
        id: 'rev-safe',
        comment: 'Short honest comment',
        created_at: '2026-12-04T00:00:00Z',
        images: sparseImages,
      };
      Object.defineProperty(throwingRow, 'rating_star', {
        enumerable: true,
        get() {
          throw new Error('rating_star getter exploded');
        },
      });
      Object.defineProperty(throwingRow, 'author_name', {
        enumerable: true,
        get() {
          throw new Error('author_name getter exploded');
        },
      });

      const safeItem = toReviewItem(
        throwingRow,
        new Map() as unknown as Record<string, number>
      );
      assert.equal(safeItem.id, 'rev-safe');
      assert.equal(safeItem.author_name, '');
      assert.equal(safeItem.rating_star, 5);
      assert.equal(Object.hasOwn(safeItem, 'rating_exact'), false);
      assert.equal(safeItem.reviewer_type, 'user');
      assert.equal(safeItem.include_in_rating, false);
      assert.equal(safeItem.verdict, null);
      assert.equal(Object.hasOwn(safeItem, 'edited_at'), false);
      assert.equal(Object.hasOwn(safeItem, 'seller_reply'), false);
      assert.equal(safeItem.helpfulness_weight, 0);
      assert.deepEqual(safeItem.criteria_ratings, {});
      assert.deepEqual(safeItem.images, [
        'https://down-vn.img.susercontent.com/valid.jpg',
      ]);

      const nonPlainItem = toReviewItem(
        new Date() as unknown as Record<string, unknown>,
        {}
      );
      assert.equal(nonPlainItem.id, '');
      assert.equal(nonPlainItem.reviewer_type, 'user');
      assert.equal(nonPlainItem.include_in_rating, false);

      const sparsePros: string[] = [];
      sparsePros[2] = 'Solid battery life';
      (sparsePros as unknown[])[3] = 999;
      const sparseCons: string[] = [];
      sparseCons[2] = 'No charger in box';

      const enriched = buildReviewItemFromMutationRecord(throwingRow, {
        pros: sparsePros,
        cons: sparseCons,
        criterionPoints: JSON.parse(
          '{"toString":{"pros":["x"],"cons":[]},"valueOf":{"pros":["y"],"cons":[]},"hasOwnProperty":{"pros":["z"],"cons":[]}}'
        ) as Record<string, { pros?: string[]; cons?: string[] }>,
      });
      assert.equal(enriched.reviewer_type, 'user');
      assert.equal(enriched.include_in_rating, false);
      assert.equal(enriched.verdict, 'unanalyzed');
      assert.equal(Object.hasOwn(enriched, 'criteria_version'), false);
      assert.deepEqual(enriched.writer_pros, ['Solid battery life']);
      assert.deepEqual(enriched.writer_cons, ['No charger in box']);
      assert.equal(Object.hasOwn(enriched, 'writer_criterion_points'), false);
    }
  );

  // 7. buildReviewV2Submission and buildEditCommunityReviewRpcArgs guard sparse arrays, unsafe keys, non-strings, and non-plain objects.
  await withPollutedPrototypes(
    {
      masterProductId: 'polluted-mp',
      verdict: 'Polluted verdict that is long enough',
      comment: 'Polluted comment',
      variation: 'Polluted variation',
      criterionPoints: { battery: { pros: ['Polluted point'], cons: [] } },
    },
    {
      0: 'Polluted array item that is long enough',
    },
    () => {
      assert.equal(
        buildReviewV2Submission(
          'smartphones',
          null as unknown as Parameters<typeof buildReviewV2Submission>[1]
        ).ok,
        false
      );
      assert.equal(
        buildReviewV2Submission(
          'smartphones',
          new Date() as unknown as Parameters<typeof buildReviewV2Submission>[1]
        ).ok,
        false
      );

      const sparsePros: string[] = [];
      sparsePros[2] = 'Screen stays bright outdoors in sunlight';
      (sparsePros as unknown[])[3] = 42;
      const sparseCons: string[] = [];
      sparseCons[2] = 'Charging speed is slower than rivals';

      const built = buildReviewV2Submission('smartphones', {
        masterProductId: 'mp-2885',
        criteriaRatings: JSON.parse(
          '{"__proto__":5,"constructor":5,"prototype":5,"toString":5,"valueOf":5,"hasOwnProperty":5,"display":5,"performance":4,"camera":4,"battery":5,"value":4}'
        ) as Record<string, number>,
        verdict: 'Great everyday phone with reliable battery.',
        pros: sparsePros,
        cons: sparseCons,
        criterionPoints: JSON.parse(
          '{"toString":{"pros":["bad"],"cons":[]},"valueOf":{"pros":["bad"],"cons":[]},"hasOwnProperty":{"pros":["bad"],"cons":[]},"battery":{"pros":["Lasts a full day easily"],"cons":[]}}'
        ) as Record<string, { pros?: string[]; cons?: string[] }>,
      });
      assert.equal(built.ok, true);
      if (built.ok) {
        assert.deepEqual(built.submission.pros, [
          'Screen stays bright outdoors in sunlight',
        ]);
        assert.deepEqual(built.submission.cons, [
          'Charging speed is slower than rivals',
        ]);
        assert.equal(
          Object.hasOwn(built.submission.criteriaRatings, 'toString'),
          false
        );
        assert.deepEqual(built.submission.criterionPoints, {
          battery: { pros: ['Lasts a full day easily'], cons: [] },
        });
      }

      const editSparsePros: string[] = [];
      editSparsePros[2] = 'Good battery';
      (editSparsePros as unknown[])[3] = { bad: true };
      const editArgs = buildEditCommunityReviewRpcArgs('rev-2885', {
        mode: 'v2',
        criteriaRatings: JSON.parse(
          '{"toString":5,"valueOf":5,"hasOwnProperty":5,"battery":4}'
        ) as Record<string, number>,
        verdict: 'Still solid after three months.',
        pros: editSparsePros,
        cons: ['Heavy'],
      });
      assert.equal('p_comment' in editArgs, false);
      assert.equal('p_variation' in editArgs, false);
      assert.equal('p_criterion_points' in editArgs, false);
      assert.deepEqual(editArgs.p_pros, ['Good battery']);
      assert.deepEqual(editArgs.p_criteria_ratings, { battery: 4 });

      assert.deepEqual(
        buildEditCommunityReviewRpcArgs(
          'rev-bad',
          new Map() as unknown as Parameters<
            typeof buildEditCommunityReviewRpcArgs
          >[1]
        ),
        { p_review_id: 'rev-bad' }
      );
    }
  );

  // 8. submitCommunityReviewV2 supports class-based SupabaseClient instances while blocking Object.prototype pollution.
  class ClassBasedRateClient {
    private readonly tag = 'rate-schema-instance';
    public seenArgs: Record<string, unknown> | null = null;
    public seenThisTag: string | null = null;

    async rpc(fn: string, args: Record<string, unknown>) {
      this.seenThisTag = this.tag;
      this.seenArgs = { fn, ...args };
      return { data: { id: 'rev-class-1' }, error: null };
    }
  }

  const classClient = new ClassBasedRateClient();
  const baseSubmission = {
    masterProductId: 'mp-class',
    authorName: 'Tester',
    variation: null,
    comment: null,
    ratingStar: 4.5,
    criteriaVersion: 7,
    criteriaRatings: { battery: 4.5 },
    verdict: 'Good overall',
    pros: ['Long battery'],
    cons: ['Average speaker'],
    criterionPoints: {},
  };
  const classSubmitRes = await submitCommunityReviewV2(
    classClient as unknown as AuthenticatedRateRequest['rateClient'],
    baseSubmission
  );
  assert.equal(classSubmitRes.ok, true);
  assert.equal(classClient.seenThisTag, 'rate-schema-instance');
  assert.equal(classClient.seenArgs?.fn, 'submit_community_review_v2');

  await withPollutedPrototypes(
    {
      rpc: async () => ({ data: { id: 'polluted-id' }, error: null }),
      data: { id: 'polluted-data-id' },
      error: { code: '42501', message: 'polluted error' },
      id: 'polluted-row-id',
      code: '22023',
    },
    {},
    async () => {
      // Client with no rpc method must NOT fall back to Object.prototype.rpc.
      const missingRpcRes = await submitCommunityReviewV2(
        {} as unknown as AuthenticatedRateRequest['rateClient'],
        baseSubmission
      );
      assert.deepEqual(missingRpcRes, {
        ok: false,
        missing: false,
        error: null,
      });

      // RPC returning {} must NOT read Object.prototype.data or Object.prototype.error.
      const emptyRpcResultClient = {
        rpc: async () => ({}),
      } as unknown as AuthenticatedRateRequest['rateClient'];
      const emptyResult = await submitCommunityReviewV2(
        emptyRpcResultClient,
        baseSubmission
      );
      assert.deepEqual(emptyResult, { ok: false, missing: false, error: null });

      // RPC returning { data: {}, error: null } must NOT read Object.prototype.id.
      const missingIdClient = {
        rpc: async () => ({ data: {}, error: null }),
      } as unknown as AuthenticatedRateRequest['rateClient'];
      const missingIdRes = await submitCommunityReviewV2(
        missingIdClient,
        baseSubmission
      );
      assert.deepEqual(missingIdRes, {
        ok: false,
        missing: false,
        error: null,
      });

      // RPC returning a throwing getter on data.id fails safely without crashing.
      const throwingData: Record<string, unknown> = {};
      Object.defineProperty(throwingData, 'id', {
        enumerable: true,
        get() {
          throw new Error('id getter exploded');
        },
      });
      const throwingIdClient = {
        rpc: async () => ({ data: throwingData, error: null }),
      } as unknown as AuthenticatedRateRequest['rateClient'];
      const throwingIdRes = await submitCommunityReviewV2(
        throwingIdClient,
        baseSubmission
      );
      assert.deepEqual(throwingIdRes, {
        ok: false,
        missing: false,
        error: null,
      });
    }
  );

  console.warn('✅ Server review-v2 prototype-key guards suite passed');
}

main();
