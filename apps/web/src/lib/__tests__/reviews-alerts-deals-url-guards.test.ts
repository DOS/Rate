import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  emptyReviewV2Draft,
  parseReviewV2Draft,
  reviewV2Errors,
  reviewV2InputFromDraft,
  reviewV2Star,
  splitEditCriteria,
  type ReviewV2Draft,
  type ReviewV2Input,
} from '../review-form-v2';
import {
  buildReviewVoteRequestBody,
  extractWriterReviewPoints,
  isFilteredOutReview,
  isPendingReview,
  mergeEditedReview,
  mergeLoadedReviews,
  reviewBadgeKind,
  sanitizeReviewTimestamp,
  sanitizeSellerReply,
  weightExplanationCopy,
} from '../review-display';
import {
  compareReviewOrderDesc,
  encodeReviewCursor,
  isAfterReviewCursor,
  isReviewCursorInBounds,
  normalizeReviewTimestamp,
  parseReviewCursor,
  type ReviewKeysetCursor,
} from '../review-cursor';
import {
  compareByQuality,
  hasSessionCookie,
  isReviewId,
  parseMyReviewValue,
  parseReviewIds,
  shownReviewTier,
  shownReviewValueGaps,
} from '../review-value-display';
import {
  ALERT_UNSUBSCRIBE_SIGNING_PREFIX,
  ALERT_UNSUBSCRIBE_TOKEN_VERSION,
  normalizeAlertUnsubscribeSecret,
  signAlertUnsubscribeToken,
  verifyAlertUnsubscribeToken,
  type SignAlertUnsubscribeTokenInput,
} from '../alert-unsubscribe-token';
import {
  isPrivateOrLocalIpLiteral,
  isSafeUnsubscribeWebhookUrl,
  validatePublicWebhookUrl,
} from '../alert-unsubscribe-webhook';
import {
  buildDealsUrlHref,
  hasDealsUrlParams,
  isDefaultDealsUrlState,
  MAX_DEALS_SEARCH_QUERY_LENGTH,
  mergeDealsSearchParams,
  normalizeDealsUrlState,
  parseDealsUrlParams,
  syncDealsHistory,
  type DealsHistoryLike,
  type DealsLocationLike,
  type DealsUrlState,
} from '../deals-url';
import {
  evaluateMerchantTrustBadge,
  type MerchantTrustBadgeInput,
} from '../merchant-trust-badge';
import type { ReviewItem } from '../rate-domain-core';
import { createHoleWatch } from './sparse-guard';

const TEST_SIGNING_KEY = 'a'.repeat(32);
const TEST_UUID_A = '11111111-1111-4111-8111-111111111111';
const TEST_UUID_B = '22222222-2222-4222-8222-222222222222';

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(
  keys: readonly string[]
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i += 1) {
    Object.defineProperty(obj, keys[i]!, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`boom:${keys[i]}`);
      },
    });
  }
  return obj;
}

function withPollutedObjectPrototype(fn: () => void): void {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = ['get', 'set', '0'];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, {
      configurable: true,
      enumerable: false,
      get() {
        throw new Error(`polluted-get:${key}`);
      },
      set() {
        throw new Error(`polluted-set:${key}`);
      },
    });
  }
  try {
    fn();
  } finally {
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      const desc = saved.get(key);
      if (desc) {
        Object.defineProperty(proto, key, desc);
      } else {
        delete proto[key];
      }
    }
  }
}

function testReviewFormV2Guards(): void {
  const revoked = makeRevokedProxy();
  const throwingInput = makeThrowingGetterObject([
    'criteriaRatings',
    'verdict',
    'pros',
    'cons',
    'criterionPoints',
    'ratings',
    'points',
    'comment',
  ]);

  // Revoked Proxy & throwing getters never throw
  assert.ok(
    Array.isArray(reviewV2Errors('smartphones', revoked as ReviewV2Input))
  );
  assert.ok(
    Array.isArray(
      reviewV2Errors('smartphones', throwingInput as unknown as ReviewV2Input)
    )
  );
  assert.equal(
    reviewV2Star('smartphones', revoked as Record<string, number>),
    null
  );
  assert.equal(
    reviewV2Star('smartphones', throwingInput as Record<string, number>),
    null
  );

  // Throwing getter inside criteriaRatings & -0 normalization
  const ratingsWithThrow = makeThrowingGetterObject(['performance']);
  Object.defineProperty(ratingsWithThrow, 'battery', {
    value: -0,
    enumerable: true,
    configurable: true,
  });
  assert.ok(
    Array.isArray(
      reviewV2Errors('smartphones', {
        criteriaRatings: ratingsWithThrow as Record<string, number>,
        verdict: 'Solid everyday phone for commuting.',
        pros: ['Battery lasts a full day'],
        cons: ['Charging speed is modest'],
      })
    )
  );

  // Sparse arrays never scan holes
  const watch = createHoleWatch();
  const sparseLines = watch.track(new Array<string>(10_000_000));
  sparseLines[0] = 'Good build quality';
  const sparseErrors = reviewV2Errors('smartphones', {
    criteriaRatings: { performance: 4, battery: 4 },
    verdict: 'Good overall value for the price.',
    pros: sparseLines,
    cons: sparseLines,
    criterionPoints: {
      performance: {
        pros: sparseLines,
        cons: sparseLines,
      },
    },
  });
  assert.ok(sparseErrors.length > 0);
  const draftFromSparse = reviewV2InputFromDraft({
    ...emptyReviewV2Draft(),
    ratings: { performance: 4 },
    verdict: 'Hello \uD800 world',
    pros: sparseLines,
    cons: sparseLines,
    points: { performance: { pros: sparseLines, cons: sparseLines } },
  });
  assert.equal(draftFromSparse.verdict, 'Hello  world');
  assert.deepEqual(draftFromSparse.pros, ['Good build quality']);
  const splitSparse = splitEditCriteria(
    'smartphones',
    { performance: 4, bad: Number.NaN, inf: Number.POSITIVE_INFINITY },
    { performance: { pros: sparseLines, cons: sparseLines } },
    null
  );
  assert.equal(splitSparse.ratings.performance, 4);
  assert.deepEqual(splitSparse.points.performance?.pros, [
    'Good build quality',
  ]);
  watch.assertNoHoleScan();

  // Surrogate-pair-safe truncation in parseReviewV2Draft & __proto__ stripping
  const emoji = '\uD83D\uDE00';
  const longVerdict = 'a'.repeat(1499) + emoji + 'tail';
  const parsedDraft = parseReviewV2Draft(
    `{"__proto__":{"polluted":true},"ratings":{"performance":4.5},"verdict":${JSON.stringify(longVerdict)},"pros":[${JSON.stringify('a'.repeat(999) + emoji)}],"cons":["Minor heat"],"comment":"ok"}`,
    'smartphones'
  );
  assert.ok(parsedDraft !== null);
  assert.equal(parsedDraft.verdict.length, 1499);
  assert.equal(parsedDraft.pros[0]?.length, 999);
  assert.equal(Object.hasOwn(parsedDraft.ratings, '__proto__'), false);

  // Non-plain draft input fails safely
  const emptyFromRevoked = reviewV2InputFromDraft(revoked as ReviewV2Draft);
  assert.equal(emptyFromRevoked.verdict, '');
  assert.deepEqual(emptyFromRevoked.pros, []);
}

function testReviewDisplayGuards(): void {
  const revoked = makeRevokedProxy();
  const throwingObj = makeThrowingGetterObject([
    'verdict',
    'flag_category',
    'include_in_rating',
    'helpfulness_weight',
    'explanationKind',
    'explanationVi',
    'weight',
    'images',
    'id',
    'method',
    'body',
    'kind',
    'criterion_key',
  ]);

  assert.equal(isPendingReview(revoked as ReviewItem), false);
  assert.equal(isPendingReview(throwingObj as unknown as ReviewItem), false);
  assert.equal(reviewBadgeKind(revoked as ReviewItem), 'authentic');
  assert.equal(isFilteredOutReview(revoked as ReviewItem), false);
  assert.equal(
    isFilteredOutReview({
      verdict: 'authentic',
      include_in_rating: true,
      helpfulness_weight: Number.NaN,
    }),
    true
  );

  // Weight explanation numeric & surrogate safety
  const negZeroCopy = weightExplanationCopy(
    {
      weight: -0,
      explanationVi: 'ok',
      explanationKind: 'low_effort',
    },
    'en\uD800'
  );
  assert.ok('key' in negZeroCopy);
  assert.equal(negZeroCopy.values.weight, '0.00');

  // Surrogate-pair-safe truncation in sanitizeSellerReply
  const emoji = '\uD83D\uDE00';
  const reply = sanitizeSellerReply('x'.repeat(4999) + emoji + 'z');
  assert.ok(reply !== null);
  assert.equal(reply.length, 4999);
  assert.equal(
    sanitizeReviewTimestamp('2026-05-01T12:00:00Z'),
    '2026-05-01T12:00:00Z'
  );
  assert.equal(sanitizeReviewTimestamp('not-a-date'), null);

  // Sparse-array safety with deterministic hole watch
  const watch = createHoleWatch();
  const sparseImages = watch.track(new Array<string>(10_000_000));
  sparseImages[0] = 'https://cdn.example.com/a.jpg';
  const merged = mergeEditedReview(
    { id: 'r1', images: sparseImages } as unknown as ReviewItem,
    { id: 'r1', images: [] } as unknown as ReviewItem
  );
  assert.deepEqual(merged.images, ['https://cdn.example.com/a.jpg']);

  const sparseReviews = watch.track(new Array<ReviewItem>(10_000_000));
  sparseReviews[0] = { id: 'r1' } as unknown as ReviewItem;
  const loaded = mergeLoadedReviews(sparseReviews, sparseReviews);
  assert.equal(loaded.length, 1);

  const sparseRows = watch.track(
    new Array<Record<string, unknown>>(10_000_000)
  );
  sparseRows[0] = {
    method: 'writer',
    kind: 'pro',
    criterion_key: 'battery',
    body: 'Long battery life',
  };
  const extracted = extractWriterReviewPoints(sparseRows);
  assert.deepEqual(extracted.criterionPoints.battery?.pros, [
    'Long battery life',
  ]);
  watch.assertNoHoleScan();

  // Prototype pollution resilience
  withPollutedObjectPrototype(() => {
    const body = buildReviewVoteRequestBody('report', 'spam');
    assert.equal(body.voteType, 'report');
    assert.equal(body.reportReason, 'spam');
    const copy = weightExplanationCopy(
      {
        weight: 1.5,
        explanationVi: 'A=1 · B=1 -> 1.50x',
        explanationKind: 'formula',
      },
      'cs'
    );
    assert.ok('text' in copy);
    assert.equal(copy.text, 'A=1 · B=1 -> 1,50x');
  });
}

function testReviewCursorGuards(): void {
  const revoked = makeRevokedProxy();
  const throwingObj = makeThrowingGetterObject([
    'created_at',
    'createdAt',
    'id',
  ]);

  assert.equal(normalizeReviewTimestamp('2026-02-31T00:00:00Z'), null);
  assert.equal(normalizeReviewTimestamp('2026-05-01T12:00:00Z\uD800'), null);
  assert.equal(
    normalizeReviewTimestamp('2026-05-01T12:00:00+00:00'),
    '2026-05-01T12:00:00Z'
  );

  assert.equal(encodeReviewCursor(revoked as { created_at?: unknown }), null);
  assert.equal(encodeReviewCursor(throwingObj), null);
  assert.equal(
    compareReviewOrderDesc(revoked as { created_at?: unknown }, throwingObj),
    0
  );
  assert.equal(
    isAfterReviewCursor(
      { created_at: '2026-05-01T12:00:00Z', id: TEST_UUID_A },
      revoked as ReviewKeysetCursor
    ),
    false
  );

  // Round-trip & bounds
  const encoded = encodeReviewCursor({
    created_at: '2026-05-01T12:00:00.123456Z',
    id: TEST_UUID_A.toUpperCase(),
  });
  assert.ok(encoded !== null);
  const parsed = parseReviewCursor(encoded);
  assert.deepEqual(parsed, {
    createdAt: '2026-05-01T12:00:00.123456Z',
    id: TEST_UUID_A,
  });
  assert.equal(isReviewCursorInBounds(parsed, Number.NaN), false);
  assert.equal(isReviewCursorInBounds(parsed, Number.POSITIVE_INFINITY), false);
  assert.equal(
    isReviewCursorInBounds(parsed, Date.parse('2026-05-02T00:00:00Z')),
    true
  );

  // __proto__ payload rejection
  const protoCursor = Buffer.from(
    `{"v":1,"c":"2026-05-01T12:00:00Z","i":"${TEST_UUID_A}","__proto__":{"evil":true}}`,
    'utf8'
  ).toString('base64url');
  assert.equal(parseReviewCursor(protoCursor), null);
}

function testReviewValueDisplayGuards(): void {
  const revoked = makeRevokedProxy();
  const throwingObj = makeThrowingGetterObject([
    'value_tier',
    'include_in_rating',
    'helpfulness_weight',
    'upvotes',
    'downvotes',
    'created_at',
    'gaps',
  ]);

  assert.equal(
    shownReviewTier(revoked as Parameters<typeof shownReviewTier>[0]),
    null
  );
  assert.equal(
    shownReviewTier(
      throwingObj as unknown as Parameters<typeof shownReviewTier>[0]
    ),
    null
  );

  const cmp = compareByQuality(
    revoked as Parameters<typeof compareByQuality>[0],
    throwingObj as unknown as Parameters<typeof compareByQuality>[0],
    () => {
      throw new Error('wilson-boom');
    }
  );
  assert.equal(Object.is(cmp, -0), false);
  assert.equal(cmp, 0);

  // Numeric & score bounds
  assert.equal(parseMyReviewValue(-0, { gaps: ['detail'] })?.score, 0);
  assert.equal(Object.is(parseMyReviewValue(-0, null)?.score, -0), false);
  assert.equal(parseMyReviewValue('0x10', null), null);
  assert.equal(parseMyReviewValue(Number.NaN, null), null);
  assert.equal(parseMyReviewValue(101, null), null);
  assert.equal(parseReviewIds([TEST_UUID_A], -1), null);
  assert.equal(parseReviewIds([TEST_UUID_A], Number.NaN), null);
  assert.equal(isReviewId(TEST_UUID_A), true);
  assert.equal(isReviewId('not-a-uuid'), false);
  assert.equal(hasSessionCookie('sb-test-auth-token=abc'), true);
  assert.equal(hasSessionCookie(''), false);

  // Sparse-array safety with deterministic hole watch
  const watch = createHoleWatch();
  const sparseGaps = watch.track(new Array<string>(10_000_000));
  sparseGaps[0] = 'detail';
  assert.deepEqual(
    shownReviewValueGaps(
      sparseGaps as Parameters<typeof shownReviewValueGaps>[0],
      true
    ),
    ['detail']
  );

  const sparseIds = watch.track(new Array<string>(10));
  sparseIds[9] = TEST_UUID_A;
  assert.equal(parseReviewIds(sparseIds), null);

  const hugeSparseIds = watch.track(new Array<string>(10_000_000));
  hugeSparseIds[0] = TEST_UUID_A;
  assert.equal(parseReviewIds(hugeSparseIds), null);
  watch.assertNoHoleScan();
}

function testAlertUnsubscribeTokenGuards(): void {
  const revoked = makeRevokedProxy();
  const throwingObj = makeThrowingGetterObject([
    'aid',
    'mid',
    'email',
    'iat',
    'exp',
    'nowSec',
  ]);

  // Secret validation
  assert.equal(
    normalizeAlertUnsubscribeSecret(`${TEST_SIGNING_KEY}\uD800`),
    null
  );
  assert.equal(normalizeAlertUnsubscribeSecret(` ${TEST_SIGNING_KEY}`), null);
  assert.equal(normalizeAlertUnsubscribeSecret('short'), null);
  assert.equal(
    normalizeAlertUnsubscribeSecret(TEST_SIGNING_KEY),
    TEST_SIGNING_KEY
  );

  // Throwing / revoked input to signAlertUnsubscribeToken
  assert.throws(() =>
    signAlertUnsubscribeToken(
      revoked as SignAlertUnsubscribeTokenInput,
      TEST_SIGNING_KEY
    )
  );
  assert.throws(() =>
    signAlertUnsubscribeToken(
      throwingObj as unknown as SignAlertUnsubscribeTokenInput,
      TEST_SIGNING_KEY
    )
  );
  assert.throws(() =>
    signAlertUnsubscribeToken(
      {
        aid: TEST_UUID_A,
        mid: TEST_UUID_B,
        email: 'user@example.com',
        iat: Number.MAX_SAFE_INTEGER + 2,
      },
      TEST_SIGNING_KEY
    )
  );

  // Valid sign & verify round-trip
  const token = signAlertUnsubscribeToken(
    {
      aid: TEST_UUID_A,
      mid: TEST_UUID_B,
      email: 'User@Example.com',
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    },
    TEST_SIGNING_KEY
  );
  const okRes = verifyAlertUnsubscribeToken(token, TEST_SIGNING_KEY, {
    nowSec: 1_700_000_100,
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.payload.email, 'user@example.com');
  }

  // Tampered signature rejected
  const parts = token.split('.');
  const badSig = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -1)}${parts[2]!.endsWith('A') ? 'B' : 'A'}`;
  const sigRes = verifyAlertUnsubscribeToken(badSig, TEST_SIGNING_KEY, {
    nowSec: 1_700_000_100,
  });
  assert.equal(sigRes.ok, false);
  if (!sigRes.ok) {
    assert.equal(sigRes.code, 'INVALID_SIGNATURE');
  }

  // Hostile options (revoked Proxy, throwing getter, NaN nowSec)
  assert.equal(
    verifyAlertUnsubscribeToken(
      token,
      TEST_SIGNING_KEY,
      revoked as { nowSec?: number }
    ).ok,
    false
  );
  assert.equal(
    verifyAlertUnsubscribeToken(
      token,
      TEST_SIGNING_KEY,
      throwingObj as { nowSec?: number }
    ).ok,
    false
  );
  assert.equal(
    verifyAlertUnsubscribeToken(token, TEST_SIGNING_KEY, { nowSec: Number.NaN })
      .ok,
    false
  );

  // Signed payload containing __proto__ key is rejected
  const protoJson = `{"v":1,"aid":"${TEST_UUID_A}","email":"a@b.co","mid":"${TEST_UUID_B}","iat":100,"exp":200,"__proto__":{}}`;
  const protoB64 = Buffer.from(protoJson, 'utf8').toString('base64url');
  const protoSig = createHmac('sha256', TEST_SIGNING_KEY)
    .update(ALERT_UNSUBSCRIBE_SIGNING_PREFIX + protoB64, 'utf8')
    .digest('base64url');
  const protoToken = `${ALERT_UNSUBSCRIBE_TOKEN_VERSION}.${protoB64}.${protoSig}`;
  const protoRes = verifyAlertUnsubscribeToken(protoToken, TEST_SIGNING_KEY, {
    nowSec: 150,
  });
  assert.equal(protoRes.ok, false);
}

async function testAlertUnsubscribeWebhookGuards(): Promise<void> {
  const revoked = makeRevokedProxy();
  const throwingObj = makeThrowingGetterObject([
    'lookup',
    'timeoutMs',
    'address',
    'family',
  ]);

  // IP literal guards (oversized, lone surrogate, private vs public)
  assert.equal(isPrivateOrLocalIpLiteral('1'.repeat(500)), true);
  assert.equal(isPrivateOrLocalIpLiteral('93.184.216.34\uD800'), true);
  assert.equal(isPrivateOrLocalIpLiteral('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrLocalIpLiteral('2002:0a00:0001::1'), true);
  assert.equal(isPrivateOrLocalIpLiteral('93.184.216.34'), false);
  assert.equal(
    isPrivateOrLocalIpLiteral('2606:2800:220:1:248:1893:25c8:1946'),
    false
  );

  // URL guards
  assert.equal(
    isSafeUnsubscribeWebhookUrl('https://hooks.example.com/unsub'),
    true
  );
  assert.equal(
    isSafeUnsubscribeWebhookUrl('http://hooks.example.com/unsub'),
    false
  );
  assert.equal(
    isSafeUnsubscribeWebhookUrl('https://user:pass@hooks.example.com/unsub'),
    false
  );
  assert.equal(
    isSafeUnsubscribeWebhookUrl('https://hooks.example.com:8443/unsub'),
    false
  );
  assert.equal(
    isSafeUnsubscribeWebhookUrl('https://hooks.example.com/\uD800'),
    false
  );

  // Hostile options
  const badOpt1 = await validatePublicWebhookUrl(
    'https://hooks.example.com/unsub',
    revoked as Parameters<typeof validatePublicWebhookUrl>[1]
  );
  assert.equal(badOpt1.ok, false);
  const badOpt2 = await validatePublicWebhookUrl(
    'https://hooks.example.com/unsub',
    throwingObj as Parameters<typeof validatePublicWebhookUrl>[1]
  );
  assert.equal(badOpt2.ok, false);

  // Sparse DNS records array never scans holes and fails closed
  const watch = createHoleWatch();
  const sparseRecords = watch.track(
    new Array<{ address: string; family?: number }>(10_000_000)
  );
  sparseRecords[0] = { address: '93.184.216.34', family: 4 };
  const sparseRes = await validatePublicWebhookUrl(
    'https://hooks.example.com/unsub',
    { lookup: async () => sparseRecords }
  );
  assert.equal(sparseRes.ok, false);

  const smallSparse = watch.track(
    new Array<{ address: string; family?: number }>(5)
  );
  smallSparse[4] = { address: '93.184.216.34', family: 4 };
  const smallSparseRes = await validatePublicWebhookUrl(
    'https://hooks.example.com/unsub',
    { lookup: async () => smallSparse }
  );
  assert.equal(smallSparseRes.ok, false);
  watch.assertNoHoleScan();

  // Throwing record getter fails closed
  const throwingRecRes = await validatePublicWebhookUrl(
    'https://hooks.example.com/unsub',
    {
      lookup: async () => [
        throwingObj as unknown as { address: string; family?: number },
      ],
    }
  );
  assert.equal(throwingRecRes.ok, false);

  // Valid public DNS resolution passes
  const validRes = await validatePublicWebhookUrl(
    'https://hooks.example.com/unsub',
    {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    }
  );
  assert.equal(validRes.ok, true);
}

function testDealsUrlGuards(): void {
  const revoked = makeRevokedProxy();
  const throwingObj = makeThrowingGetterObject([
    'cat',
    'persona',
    'saleMode',
    'sort',
    'q',
    'page',
    'validCategories',
    'maxPage',
    'basePath',
    'currentSearch',
    'hash',
    'pathname',
    'search',
    'state',
    'replaceState',
  ]);

  assert.equal(
    isDefaultDealsUrlState(
      parseDealsUrlParams(revoked as string, revoked as { maxPage?: number })
    ),
    true
  );
  assert.equal(
    isDefaultDealsUrlState(
      normalizeDealsUrlState(
        throwingObj as Partial<DealsUrlState>,
        throwingObj as { maxPage?: number }
      )
    ),
    true
  );
  assert.equal(hasDealsUrlParams('?__proto__=1&constructor=2'), false);

  // Sparse validCategories never scans holes
  const watch = createHoleWatch();
  const sparseCats = watch.track(new Array<string>(10_000_000));
  sparseCats[0] = 'smartphones';
  const parsed = parseDealsUrlParams('?cat=smartphones&page=2', {
    validCategories: sparseCats,
    maxPage: 50,
  });
  assert.equal(parsed.cat, 'smartphones');
  assert.equal(parsed.page, 2);
  watch.assertNoHoleScan();

  // Numeric & surrogate safety
  const negZeroState = normalizeDealsUrlState({
    page: -0,
    q: 'a'.repeat(MAX_DEALS_SEARCH_QUERY_LENGTH - 1) + '\uD83D\uDE00extra',
  });
  assert.equal(negZeroState.page, 1);
  assert.equal(Object.is(negZeroState.page, -0), false);
  assert.equal(negZeroState.q.length, MAX_DEALS_SEARCH_QUERY_LENGTH - 1);

  // Bounded URLSearchParams merging & lone surrogate stripping
  const hugeParams = new URLSearchParams();
  for (let i = 0; i < 600; i += 1) {
    hugeParams.append(`k${i}`, '1');
  }
  const merged = mergeDealsSearchParams(hugeParams, { page: 3 });
  assert.equal(merged.get('page'), '3');
  assert.equal(
    buildDealsUrlHref({ page: 2 }, { basePath: '/deals\uD800' }),
    '/deals?page=2'
  );

  // Hostile location/history in syncDealsHistory
  assert.equal(
    syncDealsHistory(
      revoked as DealsLocationLike,
      revoked as DealsHistoryLike,
      { page: 2 }
    ),
    false
  );
  assert.equal(
    syncDealsHistory(
      throwingObj as unknown as DealsLocationLike,
      throwingObj as unknown as DealsHistoryLike,
      { page: 2 }
    ),
    false
  );
}

function testMerchantTrustBadgeGuards(): void {
  const revoked = makeRevokedProxy();
  const throwingObj = makeThrowingGetterObject([
    'dosafe_risk_score',
    'dosafe_risk_known',
    'review_risk_score',
    'review_risk_breakdown',
    'risk_score',
    'trust_score',
    'is_official',
    'offerCount',
    'product_count',
    'activeFakeDiscountCount',
    'fakeDiscountCount',
  ]);

  // Revoked Proxy, throwing getters, and non-plain objects fail closed
  for (const hostile of [
    revoked,
    throwingObj,
    new Date(),
    new Map(),
    new Set(),
    /abc/,
  ]) {
    const res = evaluateMerchantTrustBadge(
      hostile as unknown as MerchantTrustBadgeInput
    );
    assert.equal(res.verifiedSafe, false);
    assert.equal(res.badgeCode, null);
    assert.equal(res.signals.offerCount, 0);
  }

  // Throwing breakdown & revoked breakdown
  const badBreakdownRes = evaluateMerchantTrustBadge({
    dosafe_risk_score: 5,
    review_risk_score: 10,
    review_risk_breakdown: makeThrowingGetterObject(['total_reviews']),
    is_official: true,
    offerCount: 2,
    activeFakeDiscountCount: 0,
  });
  assert.equal(badBreakdownRes.verifiedSafe, true);
  assert.equal(badBreakdownRes.signals.reviewRiskScore, 10);

  const revokedBreakdownRes = evaluateMerchantTrustBadge({
    dosafe_risk_score: 5,
    review_risk_score: 10,
    review_risk_breakdown: revoked as { total_reviews?: unknown },
    is_official: true,
    offerCount: 2,
    activeFakeDiscountCount: 0,
  });
  assert.equal(revokedBreakdownRes.verifiedSafe, true);

  // Numeric safety: -0, NaN, Infinity, unsafe integer overflow, lone surrogates
  const numericEdge = evaluateMerchantTrustBadge({
    dosafe_risk_score: -0,
    review_risk_score: '10\uD800',
    review_risk_breakdown: { total_reviews: 5 },
    trust_score: Number.NaN,
    is_official: true,
    offerCount: Number.MAX_SAFE_INTEGER + 2,
    activeFakeDiscountCount: -0,
  });
  assert.equal(numericEdge.verifiedSafe, false);
  assert.equal(Object.is(numericEdge.signals.dosafeRiskScore, -0), false);
  assert.equal(numericEdge.signals.dosafeRiskScore, 0);
  assert.equal(numericEdge.signals.offerCount, 0);
  assert.equal(
    Object.is(numericEdge.signals.activeFakeDiscountCount, -0),
    false
  );
  assert.ok(numericEdge.failedReasons.includes('invalid_review_score'));
  assert.ok(numericEdge.failedReasons.includes('no_active_offers'));

  // Prototype pollution resilience
  withPollutedObjectPrototype(() => {
    const res = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 8,
      review_risk_breakdown: { total_reviews: 15 },
      is_official: true,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    });
    assert.equal(res.verifiedSafe, true);
    assert.equal(res.badgeCode, 'verified_safe');
    assert.equal(res.signals.combinedTrustScore, 92);
  });
}

async function main(): Promise<void> {
  testReviewFormV2Guards();
  testReviewDisplayGuards();
  testReviewCursorGuards();
  testReviewValueDisplayGuards();
  testAlertUnsubscribeTokenGuards();
  await testAlertUnsubscribeWebhookGuards();
  testDealsUrlGuards();
  testMerchantTrustBadgeGuards();
  console.warn('All reviews-alerts-deals-url guard tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
