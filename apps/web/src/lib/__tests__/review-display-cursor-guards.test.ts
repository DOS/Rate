import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  blendNoteKey,
  buildReviewVoteRequestBody,
  extractWriterReviewPoints,
  isFilteredOutReview,
  isPendingReview,
  mergeEditedReview,
  mergeLoadedReviews,
  reviewBadgeKind,
  sanitizeReviewTimestamp,
  sanitizeSellerReply,
  sponsorshipBadgeKey,
  submitErrorKey,
  weightExplanationCopy,
} from '../review-display';
import {
  compareByQuality,
  hasSessionCookie,
  isReviewId,
  parseMyReviewValue,
  parseReviewIds,
  parseReviewValueTier,
  reviewTierBadgeKey,
  reviewTierRank,
  reviewValueGapKey,
  shownReviewTier,
  shownReviewValueGaps,
} from '../review-value-display';
import {
  compareReviewOrderDesc,
  encodeReviewCursor,
  isAfterReviewCursor,
  isReviewCursorInBounds,
  normalizeReviewTimestamp,
  parseReviewCursor,
} from '../review-cursor';
import type { ReviewItem } from '../rate-domain-core';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const VALID_UUID_1 = 'aaaaaaaa-1111-4222-8333-444444444444';
const VALID_UUID_2 = 'bbbbbbbb-1111-4222-8333-444444444444';

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class CustomReviewClass {
  id = VALID_UUID_1;
  verdict = 'unanalyzed';
  flag_category = 'seeding_fake';
  include_in_rating = true;
  helpfulness_weight = 1;
  value_tier = 'excellent';
  upvotes = 5;
  downvotes = 0;
  created_at = '2026-11-26T04:00:00Z';
  createdAt = '2026-11-26T04:00:00Z';
}

class CustomPointRow {
  method = 'writer';
  kind = 'pro';
  criterion_key = 'battery';
  body = 'Great battery life';
}

function makeReview(overrides: Record<string, unknown> = {}): ReviewItem {
  return {
    id: VALID_UUID_1,
    author_name: 'Buyer',
    reviewer_type: 'user',
    rating_star: 5,
    helpfulness_weight: 1,
    include_in_rating: true,
    flag_category: 'authentic',
    verdict: 'authentic',
    upvotes: 2,
    downvotes: 0,
    report_count: 0,
    comment: 'Solid product.',
    created_at: '2026-11-26T04:00:00Z',
    ...overrides,
  } as ReviewItem;
}

describe('review-display, review-value-display, and review-cursor guards (DOS/Rate#3138)', () => {
  it('stays client-safe with zero node:* imports, Buffer usage, server imports, or non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../review-display.ts',
      '../review-value-display.ts',
      '../review-cursor.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:*`);
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"][^'"]*server\/rate/,
        `${rel} must not import server/rate`
      );
      assert.doesNotMatch(
        src,
        /\bBuffer\b/,
        `${rel} must not depend on Node Buffer`
      );
      assert.equal(
        src.includes('\u2014'),
        false,
        `${rel} must not contain em-dash`
      );
      assert.equal(
        src.includes('\u2013'),
        false,
        `${rel} must not contain en-dash`
      );
      assert.equal(
        src.includes('&mdash;'),
        false,
        `${rel} must not contain &mdash;`
      );
      assert.doesNotMatch(
        src,
        /\/10\b|thang 10/i,
        `${rel} must not display /10 ratings`
      );
    }
    const reviewDisplaySrc = readFileSync(
      path.resolve(dir, '../review-display.ts'),
      'utf8'
    );
    assert.match(
      reviewDisplaySrc,
      /import\s+\{\s*formatDecimal,\s*toFormatLocale\s*\}\s+from\s+'\.\/locale-format'/,
      'review-display.ts must preserve locale-format import contract'
    );
  });

  it('defends against Object.prototype throwing getters/setters and unsafe keys', () => {
    const pollutedKeys = [
      'get',
      'set',
      'verdict',
      'flag_category',
      'include_in_rating',
      'helpfulness_weight',
      'explanationKind',
      'explanationVi',
      'weight',
      'text',
      'key',
      'values',
      'upvotes',
      'downvotes',
      'report_count',
      'images',
      'seller_reply',
      'seller_reply_at',
      'writer_criterion_points',
      'voteType',
      'reportReason',
      'pros',
      'cons',
      'criterionPoints',
      'method',
      'kind',
      'body',
      'criterion_key',
      'value_tier',
      'gaps',
      'score',
      'created_at',
      'createdAt',
      'id',
    ];
    for (const k of pollutedKeys) {
      defineRaw(Object.prototype, k, {
        configurable: true,
        get() {
          throw new Error(`polluted getter ${k}`);
        },
        set() {
          throw new Error(`polluted setter ${k}`);
        },
      });
    }
    try {
      assert.equal(isPendingReview({} as ReviewItem), false);
      assert.equal(reviewBadgeKind({} as ReviewItem), 'authentic');
      assert.equal(isFilteredOutReview({} as ReviewItem), true);
      assert.equal(sponsorshipBadgeKey('__proto__' as never), null);
      assert.equal(sponsorshipBadgeKey('constructor' as never), null);
      assert.equal(sponsorshipBadgeKey('prototype' as never), null);
      assert.equal(
        blendNoteKey('__proto__' as never),
        'blendNoteInsufficientData'
      );
      assert.equal(
        blendNoteKey('prototype' as never),
        'blendNoteInsufficientData'
      );
      assert.equal(submitErrorKey('__proto__'), 'errSubmitFailed');
      assert.equal(
        submitErrorKey('constructor', 'bad' as never),
        'errSubmitFailed'
      );

      assert.deepEqual(
        weightExplanationCopy({
          weight: 0.5,
          explanationVi: 'A=1 · B=1 -> 0.50x',
          explanationKind: 'seeding',
        }),
        { key: 'weightExplanationSeeding', values: { weight: '0,50' } }
      );
      assert.deepEqual(weightExplanationCopy({} as never), { text: '' });

      assert.deepEqual(buildReviewVoteRequestBody('report', 'fake'), {
        voteType: 'report',
        reportReason: 'fake',
      });
      assert.deepEqual(buildReviewVoteRequestBody('up'), { voteType: 'up' });

      const merged = mergeEditedReview(
        makeReview({ upvotes: 4, downvotes: 1, report_count: 2 }),
        makeReview({ comment: 'Edited' })
      );
      assert.equal(merged.upvotes, 4);
      assert.equal(merged.comment, 'Edited');

      const loaded = mergeLoadedReviews(
        [makeReview({ id: VALID_UUID_1 })],
        [makeReview({ id: VALID_UUID_1 }), makeReview({ id: VALID_UUID_2 })]
      );
      assert.equal(loaded.length, 2);

      const extracted = extractWriterReviewPoints([
        {
          method: 'writer',
          kind: 'pro',
          body: 'Fast',
          criterion_key: 'screen',
        },
        {
          method: 'writer',
          kind: 'con',
          body: 'Unsafe',
          criterion_key: '__proto__',
        },
        {
          method: 'writer',
          kind: 'con',
          body: 'Unsafe2',
          criterion_key: 'constructor',
        },
        {
          method: 'writer',
          kind: 'con',
          body: 'Unsafe3',
          criterion_key: 'prototype',
        },
      ]);
      assert.deepEqual(extracted.criterionPoints.screen, {
        pros: ['Fast'],
        cons: [],
      });
      assert.deepEqual(extracted.cons, ['Unsafe', 'Unsafe2', 'Unsafe3']);
      assert.equal(
        Object.hasOwn(extracted.criterionPoints, '__proto__'),
        false
      );
      assert.equal(
        Object.hasOwn(extracted.criterionPoints, 'constructor'),
        false
      );
      assert.equal(
        Object.hasOwn(extracted.criterionPoints, 'prototype'),
        false
      );

      assert.equal(parseReviewValueTier('__proto__'), null);
      assert.equal(parseReviewValueTier('constructor'), null);
      assert.equal(reviewValueGapKey('__proto__'), null);
      assert.equal(reviewValueGapKey('prototype'), null);
      assert.equal(shownReviewTier({} as never), null);
      assert.deepEqual(shownReviewValueGaps(['photo', 'verified'], true), [
        'photo',
      ]);
      assert.deepEqual(parseReviewIds([VALID_UUID_1]), [VALID_UUID_1]);
      assert.deepEqual(parseMyReviewValue(75, { gaps: ['photo'] }), {
        score: 75,
        gaps: ['photo'],
      });
      assert.equal(
        compareByQuality(
          {
            value_tier: 'complete',
            include_in_rating: true,
            helpfulness_weight: 1,
            upvotes: 1,
            downvotes: 0,
            created_at: '2026-11-26T04:00:00Z',
          },
          {
            value_tier: 'excellent',
            include_in_rating: true,
            helpfulness_weight: 1,
            upvotes: 1,
            downvotes: 0,
            created_at: '2026-11-26T04:00:00Z',
          },
          (u, d) => u / (u + d + 1)
        ),
        1
      );

      const token = encodeReviewCursor({
        created_at: '2026-11-26T04:00:00Z',
        id: VALID_UUID_1,
      });
      assert.ok(token);
      const parsed = parseReviewCursor(token);
      assert.deepEqual(parsed, {
        createdAt: '2026-11-26T04:00:00Z',
        id: VALID_UUID_1,
      });
      assert.equal(
        isReviewCursorInBounds(parsed, Date.parse('2026-11-26T05:00:00Z')),
        true
      );
      assert.equal(
        isAfterReviewCursor(
          { created_at: '2026-11-25T04:00:00Z', id: VALID_UUID_2 },
          parsed
        ),
        true
      );
    } finally {
      for (const k of pollutedKeys) {
        delete (Object.prototype as Record<string, unknown>)[k];
      }
    }
  });

  it('handles revoked Proxies, non-plain instances, and throwing getters without crashing', () => {
    const revObj = Proxy.revocable({ verdict: 'unanalyzed' }, {});
    revObj.revoke();
    const revokedObj = revObj.proxy as unknown;

    const revArr = Proxy.revocable([makeReview()], {});
    revArr.revoke();
    const revokedArr = revArr.proxy as unknown;

    const customReview = new CustomReviewClass();
    const customPoint = new CustomPointRow();
    const dateInst = new Date();
    const mapInst = new Map();
    const setInst = new Set();

    for (const bad of [revokedObj, customReview, dateInst, mapInst, setInst]) {
      assert.equal(isPendingReview(bad as never), false);
      assert.equal(reviewBadgeKind(bad as never), 'authentic');
      assert.equal(isFilteredOutReview(bad as never), false);
      assert.deepEqual(weightExplanationCopy(bad as never), { text: '' });
      assert.equal(shownReviewTier(bad as never), null);
      assert.equal(
        compareByQuality(bad as never, bad as never, () => 0),
        0
      );
      assert.equal(compareReviewOrderDesc(bad as never, bad as never), 0);
      assert.equal(isAfterReviewCursor(makeReview(), bad as never), false);
      assert.equal(encodeReviewCursor(bad as never), null);
      assert.equal(isReviewCursorInBounds(bad as never), false);
    }

    assert.deepEqual(
      mergeLoadedReviews(revokedArr as never, revokedArr as never),
      []
    );
    assert.deepEqual(extractWriterReviewPoints(revokedArr as never), {
      pros: [],
      cons: [],
      criterionPoints: {},
    });
    assert.deepEqual(extractWriterReviewPoints([customPoint as never]), {
      pros: [],
      cons: [],
      criterionPoints: {},
    });
    assert.deepEqual(shownReviewValueGaps(revokedArr as never, true), []);
    assert.equal(parseReviewIds(revokedArr), null);
    assert.deepEqual(parseMyReviewValue(50, revokedObj), {
      score: 50,
      gaps: [],
    });
    assert.deepEqual(parseMyReviewValue(50, customReview), {
      score: 50,
      gaps: [],
    });

    // Throwing getters on plain objects and array slots
    const throwingReview = {};
    defineRaw(throwingReview, 'verdict', {
      enumerable: true,
      get() {
        throw new Error('boom verdict');
      },
    });
    defineRaw(throwingReview, 'flag_category', {
      enumerable: true,
      get() {
        throw new Error('boom flag');
      },
    });
    defineRaw(throwingReview, 'include_in_rating', {
      enumerable: true,
      get() {
        throw new Error('boom include');
      },
    });
    defineRaw(throwingReview, 'helpfulness_weight', {
      enumerable: true,
      get() {
        throw new Error('boom weight');
      },
    });
    defineRaw(throwingReview, 'created_at', {
      enumerable: true,
      get() {
        throw new Error('boom created_at');
      },
    });
    defineRaw(throwingReview, 'id', {
      enumerable: true,
      get() {
        throw new Error('boom id');
      },
    });

    assert.equal(isPendingReview(throwingReview as never), false);
    assert.equal(reviewBadgeKind(throwingReview as never), 'authentic');
    assert.equal(isFilteredOutReview(throwingReview as never), true);
    assert.equal(shownReviewTier(throwingReview as never), null);
    assert.equal(encodeReviewCursor(throwingReview as never), null);
    assert.equal(
      compareReviewOrderDesc(throwingReview as never, throwingReview as never),
      0
    );
    assert.equal(
      compareByQuality(throwingReview as never, throwingReview as never, () => {
        throw new Error('boom wilson');
      }),
      0
    );

    const throwingSlotArray = [VALID_UUID_1];
    defineRaw(throwingSlotArray, 0, {
      enumerable: true,
      get() {
        throw new Error('boom slot');
      },
    });
    assert.equal(parseReviewIds(throwingSlotArray), null);
    assert.deepEqual(
      shownReviewValueGaps(throwingSlotArray as never, true),
      []
    );
  });

  it('never scans holes of huge sparse arrays (verified via createHoleWatch)', () => {
    const watch = createHoleWatch();

    const sparseExisting = new Array<ReviewItem>(10_000_000);
    sparseExisting[5_000_000] = makeReview({ id: VALID_UUID_1 });
    const sparseIncoming = new Array<ReviewItem>(10_000_000);
    sparseIncoming[9_999_999] = makeReview({ id: VALID_UUID_2 });
    const merged = mergeLoadedReviews(
      watch.track(sparseExisting),
      watch.track(sparseIncoming)
    );
    assert.equal(merged.length, 2);

    const sparsePoints = new Array<{
      method: string;
      kind: string;
      body: string;
    }>(10_000_000);
    sparsePoints[4_000_000] = { method: 'writer', kind: 'pro', body: 'Sharp' };
    const extracted = extractWriterReviewPoints(watch.track(sparsePoints));
    assert.deepEqual(extracted.pros, ['Sharp']);

    const sparseImages = new Array<string>(10_000_000);
    sparseImages[7_000_000] = 'https://cdn.rate.vn/photo.jpg';
    const edited = mergeEditedReview(
      makeReview(),
      makeReview({ images: watch.track(sparseImages) })
    );
    assert.deepEqual(edited.images, ['https://cdn.rate.vn/photo.jpg']);

    const sparseGaps = new Array<string>(10_000_000);
    sparseGaps[123_456] = 'photo';
    assert.deepEqual(
      shownReviewValueGaps(watch.track(sparseGaps) as never, true),
      ['photo']
    );

    const sparseIds = new Array<string>(10_000_000);
    sparseIds[0] = VALID_UUID_1;
    assert.equal(parseReviewIds(watch.track(sparseIds)), null);
    assert.equal(parseReviewIds(watch.track(sparseIds), 20_000_000), null);

    // Small sparse array with a hole must also be rejected cleanly
    const smallSparseIds = new Array<string>(3);
    smallSparseIds[0] = VALID_UUID_1;
    smallSparseIds[2] = VALID_UUID_2;
    assert.equal(parseReviewIds(watch.track(smallSparseIds)), null);

    const sparseBreakdownGaps = new Array<string>(10_000_000);
    sparseBreakdownGaps[8_000_000] = 'detail';
    assert.deepEqual(
      parseMyReviewValue(80, { gaps: watch.track(sparseBreakdownGaps) }),
      { score: 80, gaps: ['detail'] }
    );

    watch.assertNoHoleScan();
  });

  it('guards against -0, NaN, Infinity, and radix strings', () => {
    const base = makeReview();
    for (const badWeight of [
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '-0',
      '0x10',
      '0b11',
      '0o77',
    ]) {
      assert.equal(
        isFilteredOutReview({
          ...base,
          helpfulness_weight: badWeight as never,
        }),
        true,
        `expected weight ${String(badWeight)} to be filtered out`
      );
    }

    assert.deepEqual(
      weightExplanationCopy(
        { weight: -0, explanationVi: '', explanationKind: 'seeding' },
        'en'
      ),
      { key: 'weightExplanationSeeding', values: { weight: '0.00' } }
    );
    assert.deepEqual(
      weightExplanationCopy(
        {
          weight: Number.POSITIVE_INFINITY,
          explanationVi: '',
          explanationKind: 'seeding',
        },
        'en'
      ),
      { key: 'weightExplanationSeeding', values: { weight: '0.00' } }
    );

    assert.equal(
      shownReviewTier({
        value_tier: 'excellent',
        include_in_rating: true,
        helpfulness_weight: Number.NaN,
      }),
      null
    );
    assert.equal(
      shownReviewTier({
        value_tier: 'excellent',
        include_in_rating: true,
        helpfulness_weight: -0,
      }),
      null
    );

    const cmpZero = compareByQuality(
      {
        value_tier: 'basic',
        include_in_rating: true,
        helpfulness_weight: -0,
        upvotes: Number.NaN,
        downvotes: Number.POSITIVE_INFINITY,
        created_at: 'not-a-date',
      },
      {
        value_tier: 'basic',
        include_in_rating: true,
        helpfulness_weight: 0,
        upvotes: 0,
        downvotes: 0,
        created_at: 'also-invalid',
      },
      () => Number.NaN
    );
    assert.equal(Number.isFinite(cmpZero), true);
    assert.equal(Object.is(cmpZero, -0), false);

    const negZeroVal = parseMyReviewValue(-0, { gaps: [] });
    assert.ok(negZeroVal);
    assert.equal(Object.is(negZeroVal.score, -0), false);
    assert.equal(negZeroVal.score, 0);

    for (const badScore of [
      '',
      '   ',
      '0x10',
      '0b10',
      '0o10',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0.1,
      100.1,
    ]) {
      assert.equal(parseMyReviewValue(badScore, { gaps: [] }), null);
    }

    assert.equal(parseReviewIds([VALID_UUID_1], Number.NaN), null);
    assert.equal(
      parseReviewIds([VALID_UUID_1], Number.POSITIVE_INFINITY),
      null
    );
    assert.equal(parseReviewIds([VALID_UUID_1], -1), null);
    assert.deepEqual(parseReviewIds([], -0), []);

    assert.equal(
      isReviewCursorInBounds(
        { createdAt: '2026-11-26T04:00:00Z', id: VALID_UUID_1 },
        Number.NaN
      ),
      false
    );
    assert.equal(
      isReviewCursorInBounds(
        { createdAt: '2026-11-26T04:00:00Z', id: VALID_UUID_1 },
        Number.POSITIVE_INFINITY
      ),
      false
    );
  });

  it('rejects malformed cursors, non-canonical base64url, and invalid timestamps', () => {
    // Non-canonical base64url trailing bits: encode valid payload, then flip unused trailing bit
    const validToken = encodeReviewCursor({
      created_at: '2026-11-26T04:00:00Z',
      id: VALID_UUID_1,
    });
    assert.ok(validToken);
    assert.equal(
      validToken,
      Buffer.from(
        JSON.stringify({
          v: 1,
          c: '2026-11-26T04:00:00Z',
          i: VALID_UUID_1,
        }),
        'utf8'
      ).toString('base64url')
    );

    // Length % 4 === 1 is impossible in base64url
    assert.equal(parseReviewCursor('A'), null);
    assert.equal(parseReviewCursor('AAAAA'), null);

    // Non-canonical trailing bits (2-char remainder where low 4 bits != 0)
    assert.equal(parseReviewCursor('AB'), null);
    // Invalid UTF-8 sequence (0xFF 0xFE) in valid base64url
    assert.equal(parseReviewCursor('__4'), null);

    // Offset normalization +00:00 / -00:00 -> Z
    assert.equal(
      normalizeReviewTimestamp('2026-11-26T04:00:00+00:00'),
      '2026-11-26T04:00:00Z'
    );
    assert.equal(
      normalizeReviewTimestamp('2026-11-26T04:00:00-00:00'),
      '2026-11-26T04:00:00Z'
    );
    assert.equal(normalizeReviewTimestamp('2026-02-29T00:00:00Z'), null);
    assert.equal(normalizeReviewTimestamp('2026-02-31T00:00:00Z'), null);
    assert.equal(normalizeReviewTimestamp('2026-11-26T24:00:00Z'), null);
    assert.equal(normalizeReviewTimestamp('2026-11-26T00:00:00+24:00'), null);
    assert.equal(normalizeReviewTimestamp('1970-01-01T00:00:00Z'), null);

    // Symbol or throwing toString in compareReviewOrderDesc must not throw
    const throwingToString = {
      toString() {
        throw new Error('boom toString');
      },
    };
    assert.equal(
      compareReviewOrderDesc(
        { created_at: Symbol('ts'), id: VALID_UUID_1 },
        { created_at: throwingToString, id: VALID_UUID_1 }
      ),
      0
    );

    // Cursor bounds checks
    const now = Date.parse('2026-11-26T04:00:00Z');
    assert.equal(
      isReviewCursorInBounds(
        { createdAt: '1999-12-31T23:59:59Z', id: VALID_UUID_1 },
        now
      ),
      false
    );
    assert.equal(
      isReviewCursorInBounds(
        { createdAt: '2027-01-15T00:00:00Z', id: VALID_UUID_1 },
        now
      ),
      false
    );
    assert.equal(
      isReviewCursorInBounds(
        { createdAt: '2026-02-31T00:00:00Z', id: VALID_UUID_1 },
        now
      ),
      false
    );
  });

  it('sanitizes lone surrogates without splitting valid surrogate pairs on truncation', () => {
    const highLone = '\uD83D';
    const lowLone = '\uDE00';

    const copy = weightExplanationCopy({
      weight: 1,
      explanationVi: `Safe ${highLone}text${lowLone} ${'😀'.repeat(200)}`,
      explanationKind: 'formula',
    });
    assert.ok('text' in copy);
    assert.equal(LONE_SURROGATE_RE.test(copy.text), false);
    assert.ok(copy.text.includes('Safe text'));

    const reply = sanitizeSellerReply(
      `Thanks ${highLone}buyer${lowLone}\r\n${'😀'.repeat(2600)}`
    );
    assert.ok(reply);
    assert.equal(LONE_SURROGATE_RE.test(reply), false);
    assert.ok(reply.startsWith('Thanks buyer\n'));

    const points = extractWriterReviewPoints([
      {
        method: 'writer',
        kind: 'pro',
        body: `Great ${highLone}screen${lowLone} ${'😀'.repeat(80)}`,
      },
    ]);
    assert.equal(points.pros.length, 1);
    assert.equal(LONE_SURROGATE_RE.test(points.pros[0]!), false);
    assert.ok(points.pros[0]!.startsWith('Great screen'));

    assert.equal(
      sanitizeReviewTimestamp(`2026-11-26T04:00:00Z${highLone}`),
      '2026-11-26T04:00:00Z'
    );
    assert.equal(
      submitErrorKey(`AUTH_REQUIRED${highLone}`),
      'errLoginRequired'
    );
    assert.equal(
      normalizeReviewTimestamp(`2026-11-26T04:00:00Z${highLone}`),
      null
    );
    assert.equal(parseReviewCursor(`abc${highLone}`), null);
    assert.equal(
      encodeReviewCursor({
        created_at: '2026-11-26T04:00:00Z',
        id: `${VALID_UUID_1}${highLone}`,
      }),
      null
    );
  });

  it('uses stateless non-global regexes for consecutive .test() calls', () => {
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(
        weightExplanationCopy(
          {
            weight: 1.2,
            explanationVi: 'A=1 · B=1 · C=1.2 -> 1.20x',
          },
          'cs'
        ),
        { text: 'A=1 · B=1 · C=1,2 -> 1,20x' }
      );
      assert.equal(isReviewId(VALID_UUID_1), true);
      assert.equal(hasSessionCookie('sb-prod-auth-token=abc123'), true);
      assert.equal(
        normalizeReviewTimestamp('2026-11-26T04:00:00.123456Z'),
        '2026-11-26T04:00:00.123456Z'
      );
      assert.equal(reviewTierRank('excellent'), 2);
      assert.equal(reviewTierBadgeKey('complete'), 'valueTierComplete');
      const tok = encodeReviewCursor({
        created_at: '2026-11-26T04:00:00Z',
        id: VALID_UUID_1,
      });
      assert.ok(tok);
      assert.deepEqual(parseReviewCursor(tok), {
        createdAt: '2026-11-26T04:00:00Z',
        id: VALID_UUID_1,
      });
    }
  });
});
