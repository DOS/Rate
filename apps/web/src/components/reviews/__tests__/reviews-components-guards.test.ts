import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { StoredProductPointRow } from '../../../lib/product-points-display';
import type { ReviewItem } from '../../../lib/rate-domain';
import AnalyzerText, {
  analyzerText,
  sanitizeAnalyzerText,
} from '../AnalyzerText';
import ProductPointsBlock, { sanitizePointText } from '../ProductPointsBlock';
import ReviewFormV2, {
  apiFieldErrors,
  clampHalfStar5,
  isSafeCriterionKey,
  normalizeStar5,
  parseReviewSubmitPayload,
  readCriterionPoints,
  readCriterionRating,
  readReviewSubmitResponse,
  sanitizeReviewText,
} from '../ReviewFormV2';

function renderWithIntl(locale: 'vi' | 'en', node: React.ReactElement): string {
  const full = locale === 'en' ? enMessages : viMessages;
  const messages = pickClientMessages(
    full as unknown as Record<string, unknown>,
    'productDetail'
  );
  const Provider = NextIntlClientProvider as React.ComponentType<{
    locale: string;
    messages: typeof messages;
    timeZone: string;
    children?: React.ReactNode;
  }>;
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      node
    )
  );
}

describe('AnalyzerText guards', () => {
  test('sanitizeAnalyzerText strips lone surrogates and control chars while keeping valid emoji', () => {
    assert.equal(sanitizeAnalyzerText(null), '');
    assert.equal(sanitizeAnalyzerText(42), '');
    assert.equal(
      sanitizeAnalyzerText('Clean\u0000\u0007\u001b\u007f\u0085 text'),
      'Clean text'
    );
    assert.equal(
      sanitizeAnalyzerText('Hi \uD800mid\uDC00 end \uD83D\uDE00'),
      'Hi mid end \uD83D\uDE00'
    );
  });

  test('analyzerText handles non-string input and throwing translator safely', () => {
    const throwingT = (() => {
      throw new Error('boom');
    }) as unknown as Parameters<typeof analyzerText>[1];

    assert.equal(
      analyzerText(
        'Đánh giá chi tiết, hợp lệ từ người dùng thực tế.',
        throwingT
      ),
      ''
    );
    assert.equal(analyzerText(null as unknown as string, throwingT), '');

    const dirtyT = (() => 'OK\u0000\uD800') as unknown as Parameters<
      typeof analyzerText
    >[1];
    assert.equal(
      analyzerText('Đánh giá chi tiết, hợp lệ từ người dùng thực tế.', dirtyT),
      'OK'
    );
  });

  test('AnalyzerText SSR strips lone surrogates and control chars in rendered output', () => {
    const html = renderWithIntl(
      'en',
      React.createElement(AnalyzerText, {
        text: 'Pin trâu\u0000\uD800 dùng ổn định\uDC00\u001b',
      })
    );
    assert.ok(html.includes('Pin trâu'));
    assert.ok(html.includes('lang="vi"'));
    assert.equal(/\p{Cc}/u.test(html), false);
    assert.equal(/[\uD800-\uDFFF]/.test(html), false);
  });
});

describe('ProductPointsBlock guards', () => {
  const samplePoints: StoredProductPointRow[] = [
    {
      id: 'p1',
      criterion_key: 'battery',
      kind: 'pro',
      label: 'Pin trâu\u0000\uD800 dùng cả ngày',
      support: 4.5,
      reviewer_count: 5,
      has_expert: false,
      method: 'ai',
      updated_at: '2026-11-20T10:00:00Z',
    },
    {
      id: 'c1',
      criterion_key: 'camera',
      kind: 'con',
      label: 'Chụp đêm\u001b\uDC00 hơi nhiễu',
      support: 2.0,
      reviewer_count: 2,
      has_expert: false,
      method: 'ai',
      updated_at: '2026-11-20T10:00:00Z',
    },
  ];

  test('sanitizePointText strips lone surrogates and control chars', () => {
    assert.equal(sanitizePointText(undefined), '');
    assert.equal(
      sanitizePointText('Battery\u0000\uD800 life\uDC00 \uD83D\uDD0B'),
      'Battery life \uD83D\uDD0B'
    );
  });

  test('SSR guards hostile pointsReviewCount, unsafe criterion keys, and dirty labels', () => {
    for (const badCount of [-0, Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      const html = renderWithIntl(
        'en',
        React.createElement(ProductPointsBlock, {
          points: samplePoints,
          categorySlug: 'smartphones',
          pointsReviewCount: badCount,
          selectedCriterion: '__proto__',
        })
      );
      assert.ok(html.includes('data-testid="product-points-block"'));
      assert.equal(/\p{Cc}/u.test(html), false);
      assert.equal(/[\uD800-\uDFFF]/.test(html), false);
      assert.equal(html.includes('__proto__'), false);
    }
  });

  test('SSR survives revoked Proxy points prop without throwing', () => {
    const { proxy, revoke } = Proxy.revocable<StoredProductPointRow[]>([], {});
    revoke();
    const html = renderWithIntl(
      'en',
      React.createElement(ProductPointsBlock, {
        points: proxy,
        categorySlug: 'smartphones',
      })
    );
    assert.equal(html, '');
  });
});

describe('ReviewFormV2 rating and text guards', () => {
  test('normalizeStar5 enforces strict 5-star scale and rejects -0, NaN, Infinity, and out-of-range values', () => {
    assert.equal(normalizeStar5(1), 1);
    assert.equal(normalizeStar5(3.5), 3.5);
    assert.equal(normalizeStar5(4.3), 4.3);
    assert.equal(normalizeStar5(5), 5);

    for (const invalid of [
      -0,
      0,
      0.5,
      -1,
      -5,
      5.01,
      6,
      8.5,
      10,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '4',
      null,
      undefined,
    ]) {
      assert.equal(normalizeStar5(invalid), null);
    }
  });

  test('clampHalfStar5 clamps finite values to half-star steps and never returns -0 or NaN', () => {
    assert.equal(clampHalfStar5(Number.NaN), 1);
    assert.equal(clampHalfStar5(Number.POSITIVE_INFINITY), 1);
    assert.equal(clampHalfStar5(Number.NEGATIVE_INFINITY), 1);
    assert.equal(clampHalfStar5(-0), 1);
    assert.equal(Object.is(clampHalfStar5(-0), -0), false);
    assert.equal(clampHalfStar5(0.2), 1);
    assert.equal(clampHalfStar5(2.4), 2.5);
    assert.equal(clampHalfStar5(9.8), 5);
  });

  test('sanitizeReviewText strips lone surrogates and control chars while preserving multiline newlines', () => {
    assert.equal(sanitizeReviewText(null), '');
    assert.equal(
      sanitizeReviewText('Line1\nLine2\r\t\u0000\uD800x\uDC00\u001b\u007f'),
      'Line1Line2x'
    );
    assert.equal(
      sanitizeReviewText(
        'Line1\nLine2\r\n\tIndented\u0000\u000b\u001b\u007f\u009f \uDC00\uD800\uD83D\uDE00',
        true
      ),
      'Line1\nLine2\r\n\tIndented \uD83D\uDE00'
    );
  });

  test('prototype-pollution-safe criterion lookups reject unsafe keys, inherited props, throwing getters, and revoked proxies', () => {
    assert.equal(isSafeCriterionKey('battery'), true);
    assert.equal(isSafeCriterionKey('__proto__'), false);
    assert.equal(isSafeCriterionKey('constructor'), false);
    assert.equal(isSafeCriterionKey('prototype'), false);
    assert.equal(isSafeCriterionKey(''), false);

    const inherited = Object.create({ battery: 5, display: 4 }) as Record<
      string,
      unknown
    >;
    assert.deepEqual(readCriterionRating(inherited, 'battery'), {
      present: false,
      value: null,
    });
    assert.deepEqual(readCriterionRating(inherited, 'toString'), {
      present: false,
      value: null,
    });
    assert.deepEqual(readCriterionRating({ battery: 4.5 }, 'battery'), {
      present: true,
      value: 4.5,
    });
    assert.deepEqual(readCriterionRating({ battery: null }, 'battery'), {
      present: true,
      value: null,
    });
    assert.deepEqual(readCriterionRating({ battery: -0 }, 'battery'), {
      present: true,
      value: null,
    });
    assert.deepEqual(readCriterionRating({ battery: 9.5 }, 'battery'), {
      present: true,
      value: null,
    });

    const throwingRatings = {};
    Object.defineProperty(throwingRatings, 'battery', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    assert.deepEqual(readCriterionRating(throwingRatings, 'battery'), {
      present: false,
      value: null,
    });

    const { proxy: revokedRatings, revoke: revokeRatings } = Proxy.revocable<
      Record<string, unknown>
    >({}, {});
    revokeRatings();
    assert.deepEqual(readCriterionRating(revokedRatings, 'battery'), {
      present: false,
      value: null,
    });

    const inheritedPoints = Object.create({
      battery: { pros: ['Long life'], cons: [] },
    });
    assert.deepEqual(readCriterionPoints(inheritedPoints, 'battery'), {
      pros: [],
      cons: [],
    });
    assert.deepEqual(readCriterionPoints(inheritedPoints, '__proto__'), {
      pros: [],
      cons: [],
    });
    assert.deepEqual(
      readCriterionPoints(
        { battery: { pros: ['Fast charge'], cons: ['Warm'] } },
        'battery'
      ),
      { pros: ['Fast charge'], cons: ['Warm'] }
    );
  });
});

describe('ReviewFormV2 submission response and error parsing guards', () => {
  test('apiFieldErrors sanitizes fields, normalizes -0, and survives throwing getters and revoked proxies', () => {
    const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable<unknown[]>(
      [],
      {}
    );
    revokeArr();
    assert.deepEqual(apiFieldErrors(revokedArr), []);

    const throwingEntry = {};
    Object.defineProperty(throwingEntry, 'field', {
      enumerable: true,
      get() {
        throw new Error('field boom');
      },
    });

    const throwingValues = {};
    Object.defineProperty(throwingValues, 'max', {
      enumerable: true,
      get() {
        throw new Error('values boom');
      },
    });

    const parsed = apiFieldErrors([
      throwingEntry,
      {
        field: 'verdict\u0000\uD800',
        key: 'v2ErrVerdict',
        values: {
          min: -0,
          max: 200,
          bad: Number.NaN,
          inf: Number.POSITIVE_INFINITY,
          constructor: 1,
        },
      },
      {
        field: '__proto__',
        key: 'v2ErrRequired',
      },
      {
        field: 'pros',
        key: 'v2ErrCount',
        values: throwingValues,
      },
    ]);

    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]!.field, 'verdict');
    assert.equal(parsed[0]!.key, 'v2ErrVerdict');
    assert.equal(Object.is(parsed[0]!.values?.min, 0), true);
    assert.equal(parsed[0]!.values?.max, 200);
    assert.equal(Object.hasOwn(parsed[0]!.values ?? {}, 'constructor'), false);
    assert.equal(Object.hasOwn(parsed[0]!.values ?? {}, 'bad'), false);
    assert.equal(parsed[1]!.field, 'pros');
    assert.equal(parsed[1]!.values, undefined);
  });

  test('parseReviewSubmitPayload and readReviewSubmitResponse handle non-JSON, throwing getters, and revoked proxies', async () => {
    const { proxy: revokedPayload, revoke: revokePayload } = Proxy.revocable(
      {},
      {}
    );
    revokePayload();
    assert.deepEqual(parseReviewSubmitPayload(revokedPayload), {
      ok: false,
      code: undefined,
      fieldErrors: [],
    });

    const throwingPayload = {};
    Object.defineProperty(throwingPayload, 'ok', {
      enumerable: true,
      get() {
        throw new Error('ok boom');
      },
    });
    Object.defineProperty(throwingPayload, 'code', {
      enumerable: true,
      get() {
        throw new Error('code boom');
      },
    });
    assert.deepEqual(parseReviewSubmitPayload(throwingPayload), {
      ok: false,
      code: undefined,
      fieldErrors: [],
    });

    const nonJsonRes = {
      ok: false,
      status: 502,
      async json() {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    } as unknown as Response;
    assert.deepEqual(await readReviewSubmitResponse(nonJsonRes), {
      ok: false,
      fieldErrors: [],
    });

    const mismatchRes = {
      ok: false,
      status: 500,
      headers: new Headers({ 'content-type': 'application/json' }),
      async json() {
        return { ok: true, review: { id: 'rev-1' } };
      },
    } as unknown as Response;
    assert.deepEqual(await readReviewSubmitResponse(mismatchRes), {
      ok: false,
      fieldErrors: [],
    });

    const okRes = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      async json() {
        return { ok: true, review: { id: 'rev-1' } };
      },
    } as unknown as Response;
    const okParsed = await readReviewSubmitResponse(okRes);
    assert.equal(okParsed.ok, true);
    if (okParsed.ok) {
      assert.equal(okParsed.review.id, 'rev-1');
    }
  });

  test('ReviewFormV2 SSR sanitizes edit mode text and enforces strict 5-star output', () => {
    const dirtyReview: ReviewItem = {
      id: '99999999-9999-4999-8999-999999999999',
      author_name: 'Tester',
      rating_star: 4,
      comment: 'First line\nSecond line\u0000\uD800',
      variation: '256GB\u001b\uDC00',
      created_at: '2026-11-20T10:00:00Z',
      edited_at: null,
      reviewer_type: 'user',
      upvotes: 0,
      downvotes: 0,
      report_count: 0,
      helpfulness_weight: 1,
      include_in_rating: true,
      criteria_ratings: {
        display: 5,
        battery: -0,
        camera: Number.NaN,
        performance: 9.5,
      },
      writer_verdict: 'Great phone\u0000\uD800 for daily use',
      writer_pros: ['Bright screen\u0007\uD800'],
      writer_cons: ['Slow charger\u001b\uDC00'],
      verdict: 'authentic',
      fake_probability: 0,
      flag_category: 'authentic',
      reason: null,
      signals: null,
      images: [],
      seller_reply: null,
      seller_reply_at: null,
    };

    const html = renderWithIntl(
      'en',
      React.createElement(ReviewFormV2, {
        masterProductId: '22222222-2222-4222-8222-222222221727',
        productName: 'Phone Pro\u0000\uD800',
        categorySlug: 'smartphones',
        defaultAuthorName: 'Tester',
        editingReview: dirtyReview,
        onStored: () => {},
      })
    );

    assert.ok(html.includes('data-testid="review-edit-form-v2"'));
    assert.ok(html.includes('Phone Pro'));
    assert.ok(html.includes('First line\nSecond line'));
    assert.equal(html.includes('9.5'), false);
    assert.equal(/(?![\t\n\r])\p{Cc}/u.test(html), false);
    assert.equal(/[\uD800-\uDFFF]/.test(html), false);
  });
});
