import assert from 'node:assert/strict';
import {
  emptyReviewV2Draft,
  isReviewFormV2Enabled,
  parseReviewV2Draft,
  reviewV2Errors,
  reviewV2InputFromDraft,
  reviewV2Star,
  splitEditCriteria,
  type ReviewV2Input,
} from '../review-form-v2';

const fields = (input: ReviewV2Input, category = 'smartphones') =>
  reviewV2Errors(category, input).map((e) => `${e.field}:${e.key}`);

const VALID: ReviewV2Input = {
  criteriaRatings: {
    performance: 4.5,
    camera: 4,
    battery: 5,
    display: 4,
    design: 4,
    value: 3.5,
  },
  verdict: 'Hợp người chụp ảnh nhiều, không hợp người chơi game nặng.',
  pros: ['Pin dùng trọn ngày', 'Camera chụp đêm tốt'],
  cons: ['Giá hơi cao so với cấu hình'],
};

function main() {
  console.warn('🧪 Review form v2 suite');

  // On by default unless the env says "0".
  const prevV2 = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
  try {
    delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    assert.equal(isReviewFormV2Enabled(), true);
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = 'true';
    assert.equal(isReviewFormV2Enabled(), true);
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '1';
    assert.equal(isReviewFormV2Enabled(), true);
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';
    assert.equal(isReviewFormV2Enabled(), false);
  } finally {
    if (prevV2 === undefined)
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    else process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = prevV2;
  }

  assert.deepEqual(fields(VALID), []);

  // No verdict, no pro, no con: each is its own field error.
  assert.deepEqual(fields({ ...VALID, verdict: '', pros: [], cons: [] }), [
    'verdict:v2ErrVerdict',
    'pros:v2ErrCount',
    'cons:v2ErrCount',
  ]);

  // "Đáng tiền" is required; two skipped criteria are fine, three are not.
  const { value: _value, ...noValue } = VALID.criteriaRatings;
  void _value;
  assert.deepEqual(fields({ ...VALID, criteriaRatings: noValue }), [
    'criterion.value:v2ErrRequired',
  ]);
  assert.deepEqual(
    fields({
      ...VALID,
      criteriaRatings: {
        performance: 4,
        camera: 4,
        battery: 4,
        display: 4,
        value: 4,
      },
    }),
    []
  );
  assert.deepEqual(
    fields({
      ...VALID,
      criteriaRatings: { performance: 4, camera: 4, battery: 4, value: 4 },
    }),
    ['criteria:v2ErrSkipped']
  );
  // Half stars only, and only the category's own criteria.
  assert.deepEqual(
    fields({
      ...VALID,
      criteriaRatings: { ...VALID.criteriaRatings, camera: 4.3, screen: 5 },
    }),
    ['criterion.camera:v2ErrCriterion', 'criterion.screen:v2ErrCriterion']
  );

  // Line rules name the line.
  assert.deepEqual(
    fields({
      ...VALID,
      pros: ['Pin dùng trọn ngày', 'pin dùng trọn ngày!', 'abc'],
      cons: ['không có', 'Pin dùng trọn ngày'],
    }),
    [
      'pros.1:v2ErrDuplicate',
      'pros.2:v2ErrLength',
      'cons.0:v2ErrEvasive',
      'cons.1:v2ErrBoth',
    ]
  );

  // Pros and cons of a criterion: only a rated one, at most 3, real lines.
  assert.deepEqual(
    fields({
      ...VALID,
      criterionPoints: {
        battery: {
          pros: ['Sạc 30 phút được 70%'],
          cons: ['Sạc không dây chậm'],
        },
      },
    }),
    []
  );
  assert.deepEqual(
    fields({
      ...VALID,
      criteriaRatings: { ...VALID.criteriaRatings, design: null },
      criterionPoints: {
        design: { pros: ['Khung nhôm chắc chắn'] },
        sound: { pros: ['Loa to rõ'] },
        battery: {
          pros: ['Pin trâu một', 'Pin trâu hai', 'Pin trâu ba', 'Pin trâu bốn'],
          cons: ['chưa thấy', 'Hơi nóng khi sạc', 'hơi nóng khi sạc'],
        },
      },
    }),
    [
      'points.design:v2ErrCriterion',
      'points.sound:v2ErrCriterion',
      'points.battery.pros:v2ErrCount',
      'points.battery.cons.0:v2ErrEvasive',
      'points.battery.cons.2:v2ErrDuplicate',
    ]
  );

  // A line both a pro and a con of one criterion, and an empty entry.
  assert.deepEqual(
    fields({
      ...VALID,
      criterionPoints: {
        battery: { pros: ['Pin dùng hơi nóng'], cons: ['pin dùng hơi nóng'] },
        camera: { pros: [], cons: [] },
      },
    }),
    ['points.battery.cons.0:v2ErrBoth', 'points.camera:v2ErrCount']
  );

  // Criterion lines count like the RPC: NFC, invisible characters out.
  // "Đẹp❤️" is 4 there (the variation selector is not counted), too short.
  assert.deepEqual(
    fields({
      ...VALID,
      criterionPoints: { design: { pros: ['Đẹp❤️'] } },
    }),
    ['points.design.pros.0:v2ErrLength']
  );

  // A malformed body gives errors and never throws.
  assert.ok(
    reviewV2Errors('smartphones', null as unknown as ReviewV2Input).length > 0
  );
  assert.ok(
    reviewV2Errors('smartphones', {
      criteriaRatings: 'x',
      verdict: 5,
      pros: 'a',
      cons: null,
      criterionPoints: { value: 'x' },
    } as unknown as ReviewV2Input).length > 0
  );

  // The stored star is the weighted average at 0.1, never the browser's.
  // 4.5*14 + 4*22 + 5*16 + 4*14 + 4*8 + 3.5*20 = 389 / 94 = 4.138
  assert.equal(reviewV2Star('smartphones', VALID.criteriaRatings), 4.1);
  // Skipped criteria leave the weights: (5*16 + 3*20) / 36 = 3.89
  assert.equal(reviewV2Star('smartphones', { battery: 5, value: 3 }), 3.9);
  assert.equal(reviewV2Star('smartphones', {}), null);
  // Earbuds rate their own list: sound weighs 30. (5*30 + 3*15) / 45 = 4.33
  assert.equal(reviewV2Star('earbuds', { sound: 5, value: 3 }), 4.3);

  // The draft drops blank lines and points of an unrated criterion.
  const draft = {
    ...emptyReviewV2Draft(),
    ratings: { battery: 5, design: null, value: 4 },
    verdict: '  Hợp người dùng nhiều pin, đi công tác dài ngày.  ',
    pros: ['Pin trâu', '  ', ''],
    cons: [' Nặng tay '],
    points: {
      battery: { pros: ['Sạc nhanh'], cons: [''] },
      design: { pros: ['Đẹp'], cons: [] },
      value: { pros: [' '], cons: [] },
    },
  };
  assert.deepEqual(reviewV2InputFromDraft(draft), {
    criteriaRatings: { battery: 5, value: 4 },
    verdict: 'Hợp người dùng nhiều pin, đi công tác dài ngày.',
    pros: ['Pin trâu'],
    cons: ['Nặng tay'],
    criterionPoints: { battery: { pros: ['Sạc nhanh'], cons: [] } },
  });

  // A stored draft round-trips; a broken one is ignored.
  assert.deepEqual(parseReviewV2Draft(JSON.stringify(draft))?.ratings, {
    battery: 5,
    design: null,
    value: 4,
  });
  assert.equal(parseReviewV2Draft('{oops'), null);
  assert.equal(parseReviewV2Draft('null'), null);
  assert.equal(parseReviewV2Draft(null), null);
  assert.deepEqual(parseReviewV2Draft('{"pros":[1,"a"]}')?.pros, ['a']);
  // A stored star off the half steps is dropped, so the picker keeps a stop.
  assert.deepEqual(
    parseReviewV2Draft('{"ratings":{"camera":3.3,"battery":7,"value":4.5}}')
      ?.ratings,
    { value: 4.5 }
  );
  // Saved pre-v7 draft keys absent from the current category list are pruned on restore.
  const prunedMonitorDraft = parseReviewV2Draft(
    JSON.stringify({
      ratings: { display: 4.5, performance: 4, color: 5, value: 4 },
      points: {
        display: { pros: ['Màn đẹp'], cons: [] },
        color: { pros: ['Màu chuẩn'], cons: [] },
      },
    }),
    'monitors'
  );
  assert.deepEqual(prunedMonitorDraft?.ratings, { color: 5, value: 4 });
  assert.deepEqual(prunedMonitorDraft?.points, {
    color: { pros: ['Màu chuẩn'], cons: [] },
  });

  // Editing a review written with an older criteria version (DOS/Rate#2065):
  // stars on keys the newest list still has carry over; the rest are listed,
  // with their lines, so the form can show them instead of dropping them.
  const oldLaptop = splitEditCriteria(
    'laptops',
    { performance: 5, thermals: 3, keyboard: 4, value: 4 },
    {
      thermals: { pros: [], cons: ['Quạt ồn khi chơi game'] },
      keyboard: { pros: ['Phím êm'], cons: [] },
    },
    1
  );
  assert.deepEqual(oldLaptop.ratings, {
    performance: 5,
    keyboard: 4,
    value: 4,
  });
  assert.deepEqual(oldLaptop.points, {
    keyboard: { pros: ['Phím êm'], cons: [] },
  });
  assert.equal(oldLaptop.dropped.length, 1);
  assert.equal(oldLaptop.dropped[0]!.key, 'thermals');
  assert.equal(oldLaptop.dropped[0]!.star, 3);
  assert.equal(oldLaptop.dropped[0]!.label?.vi, 'Tản nhiệt và độ ồn');
  assert.deepEqual(oldLaptop.dropped[0]!.cons, ['Quạt ồn khi chơi game']);
  // What carries over is valid for the newest list: no "unknown key" error.
  // Only the skipped-criteria rule asks the writer to rate more (3 of 7 rated).
  assert.deepEqual(
    reviewV2Errors('laptops', {
      criteriaRatings: oldLaptop.ratings,
      verdict: 'Hợp văn phòng, pin tốt, quạt hơi ồn khi tải nặng.',
      pros: ['Pin dùng cả ngày'],
      cons: ['Quạt ồn khi tải nặng'],
    }).map((e) => e.key),
    ['v2ErrSkipped']
  );
  // Monitors: v6 display and performance have no key in v7.
  const oldMonitor = splitEditCriteria(
    'monitors',
    { display: 4.5, performance: 4, design: 3.5, value: 4 },
    {},
    6
  );
  assert.deepEqual(oldMonitor.ratings, { design: 3.5, value: 4 });
  assert.deepEqual(
    oldMonitor.dropped.map((d) => [d.key, d.star, d.label?.en]),
    [
      ['display', 4.5, 'Display & color'],
      ['performance', 4, 'Refresh rate & response'],
    ]
  );
  // Cameras: v6 `camera` meant "Image & video quality", so treat it as dropped under v7.
  const oldCamera = splitEditCriteria(
    'cameras',
    { camera: 5, performance: 4, value: 4 },
    { camera: { pros: ['Quay 4K nét'], cons: [] } },
    6
  );
  assert.deepEqual(oldCamera.ratings, { performance: 4, value: 4 });
  assert.deepEqual(oldCamera.points, {});
  assert.deepEqual(
    oldCamera.dropped.map((d) => [d.key, d.star, d.label?.en, d.pros]),
    [['camera', 5, 'Image & video quality', ['Quay 4K nét']]]
  );
  // Criteria v8 split-meaning keys (DOS/Rate#2070): bank-savings v2 `price`,
  // credit-cards v5 `features`, and vps-hosting v6 `performance` drop cleanly.
  const oldBank = splitEditCriteria(
    'bank-savings',
    { price: 4.5, service_quality: 4 },
    { price: { pros: ['Lãi suất ổn'], cons: [] } },
    2
  );
  assert.deepEqual(oldBank.ratings, { service_quality: 4 });
  assert.deepEqual(
    oldBank.dropped.map((d) => [d.key, d.star, d.label?.en, d.pros]),
    [['price', 4.5, 'Rates and fees', ['Lãi suất ổn']]]
  );
  const oldCard = splitEditCriteria(
    'credit-cards',
    { features: 5, price: 4, speed: 4 },
    {},
    5
  );
  assert.deepEqual(oldCard.ratings, { price: 4 });
  assert.deepEqual(
    oldCard.dropped.map((d) => [d.key, d.star, d.label?.en]),
    [
      ['features', 5, 'Cashback & rewards'],
      ['speed', 4, 'Approval & issuance speed'],
    ]
  );
  const oldVps = splitEditCriteria(
    'vps-hosting',
    { performance: 4.5, price: 4, speed: 4 },
    {},
    6
  );
  assert.deepEqual(oldVps.ratings, { price: 4 });
  assert.deepEqual(
    oldVps.dropped.map((d) => [d.key, d.star, d.label?.en]),
    [
      ['performance', 4.5, 'Performance & uptime'],
      ['speed', 4, 'Network & SSD speed'],
    ]
  );
  // A review of the newest version loses nothing; stars outside 1-5 are not stars.
  const current = splitEditCriteria(
    'smartphones',
    { camera: 4, battery: 5, value: 4, display: 9, screen: 'x' },
    { battery: { pros: ['Sạc nhanh'], cons: [] } },
    7
  );
  assert.deepEqual(current.ratings, { camera: 4, battery: 5, value: 4 });
  assert.deepEqual(current.dropped, []);
  // A key no version knows still shows (by key) rather than vanishing.
  const unknown = splitEditCriteria('laptops', { legacy_x: 4 }, null, null);
  assert.deepEqual(
    unknown.dropped.map((d) => [d.key, d.label, d.star]),
    [['legacy_x', null, 4]]
  );
  assert.deepEqual(splitEditCriteria('laptops', null, null, 1).dropped, []);

  // Prototype-key & non-plain-record guards (DOS/Rate#2682):
  assert.equal(parseReviewV2Draft('[]'), null);
  assert.equal(parseReviewV2Draft('[]', 'earbuds'), null);
  const arrayPartsDraft = parseReviewV2Draft(
    JSON.stringify({
      ratings: [5, 4],
      points: [{ pros: ['x'], cons: [] }],
    })
  );
  assert.deepEqual(arrayPartsDraft?.ratings, {});
  assert.deepEqual(arrayPartsDraft?.points, {});
  const arrayPointEntryDraft = parseReviewV2Draft(
    JSON.stringify({
      ratings: { sound: 4 },
      points: { sound: ['not-an-object'] },
    })
  );
  assert.deepEqual(arrayPointEntryDraft?.points, {});

  const protoPayloadRaw =
    '{"ratings":{"__proto__":5,"constructor":4,"prototype":3,"sound":4},"points":{"__proto__":{"pros":["x"],"cons":[]},"constructor":{"pros":["y"],"cons":[]},"prototype":{"pros":["z"],"cons":[]},"sound":{"pros":["good"],"cons":[]}}}';
  for (const slug of [undefined, 'earbuds'] as const) {
    const parsed = parseReviewV2Draft(protoPayloadRaw, slug);
    assert.ok(parsed);
    assert.equal(Object.getPrototypeOf(parsed.ratings), Object.prototype);
    assert.equal(Object.getPrototypeOf(parsed.points), Object.prototype);
    assert.equal(Object.hasOwn(parsed.ratings, '__proto__'), false);
    assert.equal(Object.hasOwn(parsed.ratings, 'constructor'), false);
    assert.equal(Object.hasOwn(parsed.ratings, 'prototype'), false);
    assert.equal(Object.hasOwn(parsed.points, '__proto__'), false);
    assert.equal(Object.hasOwn(parsed.points, 'constructor'), false);
    assert.equal(Object.hasOwn(parsed.points, 'prototype'), false);
    assert.deepEqual(parsed.ratings, { sound: 4 });
    assert.deepEqual(parsed.points, { sound: { pros: ['good'], cons: [] } });
  }

  // Inherited Object.prototype keys in draft.points must not leak when unrated.
  const inheritedKeyDraft = {
    ...emptyReviewV2Draft(),
    ratings: { sound: 4 },
    points: {
      toString: { pros: ['leak'], cons: [] },
      constructor: { pros: ['leak'], cons: [] },
      valueOf: { pros: ['leak'], cons: [] },
      sound: { pros: ['Am thanh ro'], cons: [] },
    },
  };
  const inputFromInherited = reviewV2InputFromDraft(inheritedKeyDraft);
  assert.deepEqual(inputFromInherited.criterionPoints, {
    sound: { pros: ['Am thanh ro'], cons: [] },
  });
  const protoDraft = JSON.parse(
    '{"ratings":{"__proto__":5,"constructor":4,"prototype":3,"sound":4},"verdict":"Good","pros":["p"],"cons":["c"],"points":{"__proto__":{"pros":["x"],"cons":[]},"constructor":{"pros":["y"],"cons":[]},"sound":{"pros":["clear"],"cons":[]}},"comment":""}'
  );
  const inputFromProtoDraft = reviewV2InputFromDraft(protoDraft);
  assert.deepEqual(inputFromProtoDraft.criteriaRatings, { sound: 4 });
  assert.deepEqual(inputFromProtoDraft.criterionPoints, {
    sound: { pros: ['clear'], cons: [] },
  });

  // splitEditCriteria ignores reserved prototype keys and non-object inputs.
  const protoRatings = JSON.parse(
    '{"__proto__":5,"constructor":4,"prototype":3,"camera":4,"battery":5}'
  ) as Record<string, unknown>;
  const protoPoints = JSON.parse(
    '{"__proto__":{"pros":["x"],"cons":[]},"constructor":{"pros":["y"],"cons":[]},"prototype":{"pros":["z"],"cons":[]},"camera":{"pros":["Net"],"cons":[]}}'
  ) as Record<string, { pros?: readonly string[]; cons?: readonly string[] }>;
  const splitProto = splitEditCriteria(
    'smartphones',
    protoRatings,
    protoPoints,
    7
  );
  assert.deepEqual(splitProto.ratings, { camera: 4, battery: 5 });
  assert.deepEqual(splitProto.points, { camera: { pros: ['Net'], cons: [] } });
  assert.deepEqual(splitProto.dropped, []);
  const splitArrays = splitEditCriteria(
    'smartphones',
    ['bad'] as unknown as Record<string, unknown>,
    ['bad'] as unknown as Record<string, { pros?: string[]; cons?: string[] }>,
    7
  );
  assert.deepEqual(splitArrays.ratings, {});
  assert.deepEqual(splitArrays.points, {});
  assert.deepEqual(splitArrays.dropped, []);

  // Draft parser hardening (DOS/Rate#2733):
  // 1. Non-string, empty, and oversized (> 64,000 chars) raw inputs return null.
  assert.equal(parseReviewV2Draft(''), null);
  assert.equal(parseReviewV2Draft(123 as unknown as string), null);
  assert.equal(
    parseReviewV2Draft(JSON.stringify({ comment: 'c'.repeat(64_001) })),
    null
  );

  // 2. Inherited Object.prototype properties are ignored cleanly.
  const protoRecord = Object.prototype as Record<string, unknown>;
  const pollutedKeys = [
    'ratings',
    'points',
    'verdict',
    'pros',
    'cons',
    'comment',
  ] as const;
  const savedProtoProps = new Map<string, PropertyDescriptor | undefined>();
  for (const key of pollutedKeys) {
    savedProtoProps.set(
      key,
      Object.getOwnPropertyDescriptor(Object.prototype, key)
    );
  }
  try {
    Object.defineProperty(protoRecord, 'ratings', {
      value: { sound: 5 },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(protoRecord, 'points', {
      value: { sound: { pros: ['polluted'], cons: ['polluted'] } },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(protoRecord, 'verdict', {
      value: 'polluted verdict',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(protoRecord, 'pros', {
      value: ['polluted pro'],
      configurable: true,
      writable: true,
    });
    Object.defineProperty(protoRecord, 'cons', {
      value: ['polluted con'],
      configurable: true,
      writable: true,
    });
    Object.defineProperty(protoRecord, 'comment', {
      value: 'polluted comment',
      configurable: true,
      writable: true,
    });

    const cleanFromEmpty = parseReviewV2Draft('{}');
    assert.deepEqual(cleanFromEmpty, {
      ratings: {},
      verdict: '',
      pros: [''],
      cons: [''],
      points: {},
      comment: '',
    });

    // Per-criterion entries missing own pros/cons must not inherit Object.prototype.pros/cons.
    const cleanCriterionEntry = parseReviewV2Draft(
      JSON.stringify({ points: { sound: {} } }),
      'earbuds'
    );
    assert.deepEqual(cleanCriterionEntry?.points, {
      sound: { pros: [], cons: [] },
    });
  } finally {
    for (const key of pollutedKeys) {
      const desc = savedProtoProps.get(key);
      if (desc) Object.defineProperty(Object.prototype, key, desc);
      else delete protoRecord[key];
    }
  }

  // 3. Oversized string fields are capped while valid form/API bounds round-trip intact.
  const boundedDraft = parseReviewV2Draft(
    JSON.stringify({
      ratings: { sound: 4.5 },
      verdict: 'v'.repeat(2_000),
      pros: ['p'.repeat(1_500)],
      cons: ['c'.repeat(1_500)],
      points: {
        sound: {
          pros: ['a'.repeat(1_500)],
          cons: ['b'.repeat(1_500)],
        },
      },
      comment: 'm'.repeat(15_000),
    }),
    'earbuds'
  );
  assert.ok(boundedDraft);
  assert.equal(boundedDraft.verdict.length, 1_500);
  assert.equal(boundedDraft.pros[0]?.length, 1_000);
  assert.equal(boundedDraft.cons[0]?.length, 1_000);
  assert.equal(boundedDraft.points.sound?.pros[0]?.length, 1_000);
  assert.equal(boundedDraft.points.sound?.cons[0]?.length, 1_000);
  assert.equal(boundedDraft.comment.length, 10_000);

  const validMaxDraftInput = {
    ratings: { sound: 4, value: 4.5 },
    verdict: 'v'.repeat(1_200),
    pros: ['p'.repeat(600)],
    cons: ['c'.repeat(600)],
    points: {
      sound: {
        pros: ['a'.repeat(600)],
        cons: ['b'.repeat(600)],
      },
    },
    comment: 'm'.repeat(3_000),
  };
  const parsedMaxValid = parseReviewV2Draft(
    JSON.stringify(validMaxDraftInput),
    'earbuds'
  );
  assert.deepEqual(parsedMaxValid, validMaxDraftInput);

  console.warn('✅ Review form v2 suite passed');
}

main();
