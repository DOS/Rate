import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import type { ReviewItem } from '../../../lib/review-scoring';
import {
  isJsonResponseContentType,
  isValidReviewVoteSuccessPayload,
  loadMyReviewHints,
  parseReviewListFetchResponse,
  parseReviewMutationFetchResponse,
  parseReviewVoteFetchResponse,
  persistReconciledReviewVote,
  readJsonOrCancelBody,
  reconcileStoredLocalReviewsCache,
  settleReviewMutationResponse,
  settleReviewVoteResponse,
  type ReviewFetchResponseLike,
  type ReviewStorageLike,
} from '../JReviewsSection';

const jreviewsSrc = readFileSync(
  new URL('../JReviewsSection.tsx', import.meta.url),
  'utf8'
);

const VALID_REVIEW: ReviewItem = {
  id: '11111111-1111-4111-8111-111111111111',
  author_name: 'Verified Buyer',
  rating_star: 5,
  comment: 'Bright OLED screen and steady battery life all week.',
  variation: '256GB',
  created_at: '2026-12-20T10:00:00Z',
  reviewer_type: 'user',
  origin: 'community',
  upvotes: 3,
  downvotes: 0,
  report_count: 0,
  helpfulness_weight: 1.15,
  criteria_ratings: { display: 5, battery: 5 },
  verdict: 'authentic',
  fake_probability: 0.04,
  flag_category: 'authentic',
  reason: null,
  signals: null,
  include_in_rating: true,
};

function makeMockResponse(options: {
  readonly ok: boolean;
  readonly status: number;
  readonly contentType?: string | null;
  readonly omitHeaders?: boolean;
  readonly headersThrow?: boolean;
  readonly jsonValue?: unknown;
  readonly jsonThrows?: boolean;
  readonly onJson?: () => Promise<unknown>;
}): {
  readonly response: ReviewFetchResponseLike;
  readonly getJsonCalls: () => number;
  readonly getCancelCalls: () => number;
} {
  let jsonCalls = 0;
  let cancelCalls = 0;

  const headers = options.omitHeaders
    ? undefined
    : options.headersThrow
      ? {
          get: () => {
            throw new Error('headers read failure');
          },
        }
      : {
          get: (name: string) => {
            if (name.toLowerCase() === 'content-type') {
              return options.contentType ?? null;
            }
            return null;
          },
        };

  const response: ReviewFetchResponseLike = {
    ok: options.ok,
    status: options.status,
    headers,
    body: {
      cancel: async () => {
        cancelCalls += 1;
      },
    },
    json: async () => {
      jsonCalls += 1;
      if (options.onJson) {
        return options.onJson();
      }
      if (options.jsonThrows) {
        throw new SyntaxError('Unexpected token < in JSON');
      }
      return options.jsonValue;
    },
  };

  return {
    response,
    getJsonCalls: () => jsonCalls,
    getCancelCalls: () => cancelCalls,
  };
}

function extractFetchCallSnippets(source: string): string[] {
  const calls: string[] = [];
  const fetchRe = /\bfetch\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = fetchRe.exec(source)) !== null) {
    const start = match.index;
    const openParen = source.indexOf('(', start);
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    let escaped = false;
    let end = source.length;

    for (let i = openParen; i < source.length; i += 1) {
      const ch = source[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && (inSingle || inDouble || inTemplate)) {
        escaped = true;
        continue;
      }
      if (!inDouble && !inTemplate && ch === "'") {
        inSingle = !inSingle;
        continue;
      }
      if (!inSingle && !inTemplate && ch === '"') {
        inDouble = !inDouble;
        continue;
      }
      if (!inSingle && !inDouble && ch === '`') {
        inTemplate = !inTemplate;
        continue;
      }
      if (inSingle || inDouble || inTemplate) {
        continue;
      }
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    calls.push(source.slice(start, end));
  }
  return calls;
}

describe('JReviewsSection JSON content-type & readJsonOrCancelBody guards (DOS/Rate#5163)', () => {
  it('accepts strict application/json and +json media types case-insensitively and rejects non-JSON or hostile headers', () => {
    for (const validCt of [
      'application/json',
      'APPLICATION/JSON; charset=utf-8',
      'application/problem+json; charset=UTF-8',
      'application/vnd.api+json',
      'application/ld+json; profile="https://example.org"',
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: validCt,
      });
      assert.equal(
        isJsonResponseContentType(mock.response),
        true,
        `expected JSON content-type to pass: ${validCt}`
      );
    }

    for (const invalidCt of [
      'text/html; charset=utf-8',
      'text/plain',
      'application/octet-stream',
      '+json',
      'application/+json',
      'application/json+xml',
      '',
      null,
      `application/json; ${'a'.repeat(520)}`,
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: invalidCt,
      });
      assert.equal(
        isJsonResponseContentType(mock.response),
        false,
        `expected non-JSON content-type to fail: ${String(invalidCt)}`
      );
    }

    assert.equal(
      isJsonResponseContentType(
        makeMockResponse({ ok: true, status: 200, omitHeaders: true }).response
      ),
      false
    );
    assert.equal(
      isJsonResponseContentType(
        makeMockResponse({ ok: true, status: 200, headersThrow: true }).response
      ),
      false
    );
  });

  it('readJsonOrCancelBody rejects non-OK, 204/205, non-JSON, throwing .json(), non-plain bodies, and aborted signals', async () => {
    const unreadCases = [
      { ok: false, status: 401, contentType: 'application/json' },
      { ok: false, status: 429, contentType: 'text/html' },
      { ok: false, status: 502, contentType: 'text/html; charset=utf-8' },
      { ok: false, status: 503, contentType: 'text/html' },
      { ok: true, status: 204, contentType: 'application/json' },
      { ok: true, status: 205, contentType: 'application/json' },
      { ok: true, status: 200, contentType: 'text/html; charset=utf-8' },
      { ok: true, status: 200, contentType: null },
      { ok: true, status: 200, omitHeaders: true },
      { ok: true, status: 200, headersThrow: true },
    ];

    for (const item of unreadCases) {
      const mock = makeMockResponse({ ...item, jsonValue: { ok: true } });
      assert.equal(await readJsonOrCancelBody(mock.response), null);
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }

    const throwing = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonThrows: true,
    });
    assert.equal(await readJsonOrCancelBody(throwing.response), null);
    assert.equal(throwing.getJsonCalls(), 1);
    assert.equal(throwing.getCancelCalls(), 1);

    for (const nonPlain of [
      null,
      [],
      'text',
      42,
      true,
      Object.create({ ok: true }),
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        jsonValue: nonPlain,
      });
      assert.equal(await readJsonOrCancelBody(mock.response), null);
      assert.equal(mock.getJsonCalls(), 1);
    }

    const preAborted = new AbortController();
    preAborted.abort();
    const abortedMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true },
    });
    assert.equal(
      await readJsonOrCancelBody(abortedMock.response, preAborted.signal),
      null
    );
    assert.equal(abortedMock.getJsonCalls(), 0);
    assert.equal(abortedMock.getCancelCalls(), 1);

    const midAbort = new AbortController();
    const pendingMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      onJson: () => new Promise(() => {}),
    });
    const pendingPromise = readJsonOrCancelBody(
      pendingMock.response,
      midAbort.signal
    );
    await Promise.resolve();
    midAbort.abort();
    assert.equal(await pendingPromise, null);
    assert.equal(pendingMock.getCancelCalls(), 1);

    const valid = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/problem+json; charset=utf-8',
      jsonValue: { ok: true, ids: ['abc'] },
    });
    assert.deepEqual(await readJsonOrCancelBody(valid.response), {
      ok: true,
      ids: ['abc'],
    });
    assert.equal(valid.getJsonCalls(), 1);
    assert.equal(valid.getCancelCalls(), 0);
  });
});

describe('parseReviewListFetchResponse (DOS/Rate#5163)', () => {
  it('accepts valid 200 review list envelopes and normalizes optional cursor and totalCount', async () => {
    const valid = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json; charset=utf-8',
      jsonValue: {
        ok: true,
        data: [VALID_REVIEW],
        nextCursor: 'cursor-page-2',
        totalCount: 42,
      },
    });
    assert.deepEqual(await parseReviewListFetchResponse(valid.response), {
      kind: 'ok',
      reviews: [VALID_REVIEW],
      nextCursor: 'cursor-page-2',
      totalCount: 42,
    });
    assert.equal(valid.getJsonCalls(), 1);
    assert.equal(valid.getCancelCalls(), 0);

    const emptyValid = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        data: [],
        nextCursor: '',
        totalCount: -5,
      },
    });
    assert.deepEqual(await parseReviewListFetchResponse(emptyValid.response), {
      kind: 'ok',
      reviews: [],
      nextCursor: null,
      totalCount: null,
    });
  });

  it('cancels unread bodies on 429, 204/205, HTML 200/502/503, and rejects malformed 2xx list envelopes', async () => {
    for (const ct of ['text/html', 'application/json']) {
      const rateLimited = makeMockResponse({
        ok: false,
        status: 429,
        contentType: ct,
        jsonValue: { ok: false, code: 'RATE_LIMIT_EXCEEDED' },
      });
      assert.deepEqual(
        await parseReviewListFetchResponse(rateLimited.response),
        { kind: 'rate_limit' }
      );
      assert.equal(rateLimited.getJsonCalls(), 0);
      assert.equal(rateLimited.getCancelCalls(), 1);
    }

    for (const badRes of [
      { ok: true, status: 204, contentType: 'application/json' },
      { ok: true, status: 205, contentType: 'application/json' },
      { ok: true, status: 200, contentType: 'text/html; charset=utf-8' },
      { ok: false, status: 502, contentType: 'text/html' },
      { ok: false, status: 503, contentType: 'text/html' },
      { ok: true, status: 200, contentType: null },
    ]) {
      const mock = makeMockResponse({
        ...badRes,
        jsonValue: { ok: true, data: [] },
      });
      assert.deepEqual(await parseReviewListFetchResponse(mock.response), {
        kind: 'error',
      });
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }

    const sparseReviews = new Array(2);
    sparseReviews[1] = VALID_REVIEW;

    const malformedPayloads: unknown[] = [
      null,
      [],
      '<html>edge</html>',
      { ok: false, data: [VALID_REVIEW] },
      { ok: 'true', data: [VALID_REVIEW] },
      Object.create({ ok: true, data: [VALID_REVIEW] }),
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: {} },
      { ok: true, data: ['bad'] },
      { ok: true, data: [null] },
      { ok: true, data: [{}] },
      { ok: true, data: [{ id: '' }] },
      { ok: true, data: [{ id: '   ' }] },
      { ok: true, data: [{ id: '__proto__' }] },
      { ok: true, data: [Object.create(VALID_REVIEW)] },
      { ok: true, data: sparseReviews },
      { ok: true, data: [{ ...VALID_REVIEW, rating_star: 6 }] },
      { ok: true, data: [{ ...VALID_REVIEW, helpfulness_weight: -1 }] },
      { ok: true, data: [{ ...VALID_REVIEW, comment: 123 }] },
    ];

    for (const payload of malformedPayloads) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        jsonValue: payload,
      });
      assert.deepEqual(await parseReviewListFetchResponse(mock.response), {
        kind: 'error',
      });
    }

    const throwing = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonThrows: true,
    });
    assert.deepEqual(await parseReviewListFetchResponse(throwing.response), {
      kind: 'error',
    });
    assert.equal(throwing.getCancelCalls(), 1);
  });

  it('returns aborted and cancels unread body when signal aborts before or during JSON read', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const mock1 = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true, data: [] },
    });
    assert.deepEqual(
      await parseReviewListFetchResponse(mock1.response, preAborted.signal),
      { kind: 'aborted' }
    );
    assert.equal(mock1.getJsonCalls(), 0);
    assert.equal(mock1.getCancelCalls(), 1);

    const midAborted = new AbortController();
    const mock2 = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      onJson: () => new Promise(() => {}),
    });
    const promise = parseReviewListFetchResponse(
      mock2.response,
      midAborted.signal
    );
    await Promise.resolve();
    midAborted.abort();
    assert.deepEqual(await promise, { kind: 'aborted' });
    assert.equal(mock2.getCancelCalls(), 1);
  });
});

describe('parseReviewMutationFetchResponse (DOS/Rate#5163)', () => {
  it('accepts valid 200 create, edit, and delete payloads', async () => {
    for (const mode of ['create', 'edit'] as const) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json; charset=utf-8',
        jsonValue: { ok: true, review: VALID_REVIEW },
      });
      assert.deepEqual(
        await parseReviewMutationFetchResponse(mock.response, { mode }),
        { kind: 'ok', review: VALID_REVIEW }
      );
      assert.equal(mock.getJsonCalls(), 1);
      assert.equal(mock.getCancelCalls(), 0);
    }

    const delMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true },
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(delMock.response, {
        mode: 'delete',
      }),
      { kind: 'ok', review: null }
    );
    assert.equal(delMock.getJsonCalls(), 1);
    assert.equal(delMock.getCancelCalls(), 0);
  });

  it('handles 401 by cancelling unread body without parsing JSON across create, edit, and delete', async () => {
    for (const mode of ['create', 'edit', 'delete'] as const) {
      for (const ct of ['application/json', 'text/html', null]) {
        const mock = makeMockResponse({
          ok: false,
          status: 401,
          contentType: ct,
          jsonValue: { ok: false, code: 'AUTH_REQUIRED' },
        });
        assert.deepEqual(
          await parseReviewMutationFetchResponse(mock.response, { mode }),
          { kind: 'auth' }
        );
        assert.equal(mock.getJsonCalls(), 0);
        assert.equal(mock.getCancelCalls(), 1);
      }
    }
  });

  it('handles non-OK HTML 429/502/503 without throwing and parses JSON error codes safely', async () => {
    const html429 = makeMockResponse({
      ok: false,
      status: 429,
      contentType: 'text/html; charset=utf-8',
      jsonThrows: true,
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(html429.response, {
        mode: 'create',
      }),
      { kind: 'error', code: 'RATE_LIMIT_EXCEEDED' }
    );
    assert.equal(html429.getJsonCalls(), 0);
    assert.equal(html429.getCancelCalls(), 1);

    for (const status of [502, 503]) {
      const htmlErr = makeMockResponse({
        ok: false,
        status,
        contentType: 'text/html',
        jsonThrows: true,
      });
      assert.deepEqual(
        await parseReviewMutationFetchResponse(htmlErr.response, {
          mode: 'edit',
        }),
        { kind: 'error', code: null }
      );
      assert.equal(htmlErr.getJsonCalls(), 0);
      assert.equal(htmlErr.getCancelCalls(), 1);
    }

    const json409 = makeMockResponse({
      ok: false,
      status: 409,
      contentType: 'application/json',
      jsonValue: { ok: false, code: 'DUPLICATE_REVIEW' },
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(json409.response, {
        mode: 'create',
      }),
      { kind: 'error', code: 'DUPLICATE_REVIEW' }
    );
    assert.equal(json409.getJsonCalls(), 1);
    assert.equal(json409.getCancelCalls(), 0);

    const json429NoCode = makeMockResponse({
      ok: false,
      status: 429,
      contentType: 'application/json',
      jsonValue: { ok: false, error: 'Too many requests' },
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(json429NoCode.response, {
        mode: 'delete',
      }),
      { kind: 'error', code: 'RATE_LIMIT_EXCEEDED' }
    );

    const json429Throws = makeMockResponse({
      ok: false,
      status: 429,
      contentType: 'application/json',
      jsonThrows: true,
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(json429Throws.response, {
        mode: 'create',
      }),
      { kind: 'error', code: 'RATE_LIMIT_EXCEEDED' }
    );
    assert.equal(json429Throws.getCancelCalls(), 1);

    const json500Array = makeMockResponse({
      ok: false,
      status: 500,
      contentType: 'application/json',
      jsonValue: ['not-a-record'],
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(json500Array.response, {
        mode: 'delete',
      }),
      { kind: 'error', code: null }
    );
  });

  it('rejects 204/205, HTML 200, and malformed 2xx create/edit/delete envelopes', async () => {
    for (const mode of ['create', 'edit', 'delete'] as const) {
      for (const bad of [
        { ok: true, status: 204, contentType: 'application/json' },
        { ok: true, status: 205, contentType: 'application/json' },
        { ok: true, status: 200, contentType: 'text/html; charset=utf-8' },
        { ok: true, status: 200, contentType: null },
      ]) {
        const mock = makeMockResponse({
          ...bad,
          jsonValue: { ok: true, review: VALID_REVIEW },
        });
        assert.deepEqual(
          await parseReviewMutationFetchResponse(mock.response, { mode }),
          { kind: 'error', code: null }
        );
        assert.equal(mock.getJsonCalls(), 0);
        assert.equal(mock.getCancelCalls(), 1);
      }
    }

    const malformedCreateEditPayloads: unknown[] = [
      null,
      [],
      'bad',
      { ok: false },
      { ok: false, code: 'INVALID_BODY' },
      { ok: true },
      { ok: true, review: null },
      { ok: true, review: {} },
      { ok: true, review: { id: '' } },
      { ok: true, review: { id: '   ' } },
      { ok: true, review: { id: 'constructor' } },
      { ok: true, review: 'bad' },
      { ok: true, review: [] },
      { ok: true, review: Object.create(VALID_REVIEW) },
      { ok: true, review: { ...VALID_REVIEW, rating_star: Number.NaN } },
      Object.create({ ok: true, review: VALID_REVIEW }),
    ];

    for (const mode of ['create', 'edit'] as const) {
      for (const payload of malformedCreateEditPayloads) {
        const mock = makeMockResponse({
          ok: true,
          status: 200,
          contentType: 'application/json',
          jsonValue: payload,
        });
        const res = await parseReviewMutationFetchResponse(mock.response, {
          mode,
        });
        assert.equal(
          res.kind,
          'error',
          `mode=${mode} must reject malformed 2xx payload`
        );
      }
    }

    for (const payload of [
      null,
      [],
      { ok: false },
      { ok: 'true' },
      Object.create({ ok: true }),
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        jsonValue: payload,
      });
      const res = await parseReviewMutationFetchResponse(mock.response, {
        mode: 'delete',
      });
      assert.equal(res.kind, 'error');
    }

    const throwing200 = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonThrows: true,
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(throwing200.response, {
        mode: 'create',
      }),
      { kind: 'error', code: null }
    );
    assert.equal(throwing200.getCancelCalls(), 1);
  });

  it('returns aborted and cancels unread body when mutation signal aborts', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const mock1 = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true, review: VALID_REVIEW },
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(mock1.response, {
        mode: 'create',
        signal: preAborted.signal,
      }),
      { kind: 'aborted' }
    );
    assert.equal(mock1.getJsonCalls(), 0);
    assert.equal(mock1.getCancelCalls(), 1);

    const midAborted = new AbortController();
    const mock2 = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      onJson: () => new Promise(() => {}),
    });
    const promise = parseReviewMutationFetchResponse(mock2.response, {
      mode: 'delete',
      signal: midAborted.signal,
    });
    await Promise.resolve();
    midAborted.abort();
    assert.deepEqual(await promise, { kind: 'aborted' });
    assert.equal(mock2.getCancelCalls(), 1);
  });
});

describe('parseReviewVoteFetchResponse & prototype-safe vote payload validation (DOS/Rate#5163)', () => {
  it('accepts valid 200 JSON vote payloads and rejects prototype-inherited vote payloads', async () => {
    const validPayload = {
      ok: true,
      upvotes: 4,
      downvotes: 1,
      reports: 0,
      helpfulnessWeight: 1.25,
    };
    assert.equal(isValidReviewVoteSuccessPayload(validPayload), true);
    assert.equal(
      isValidReviewVoteSuccessPayload(Object.create(validPayload)),
      false
    );

    const mock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: validPayload,
    });
    assert.deepEqual(await parseReviewVoteFetchResponse(mock.response), {
      kind: 'ok',
      payload: validPayload,
    });
    assert.equal(mock.getJsonCalls(), 1);
    assert.equal(mock.getCancelCalls(), 0);
  });

  it('handles 401, 204/205, HTML 200/429/502/503, and JSON error codes cleanly', async () => {
    const auth401 = makeMockResponse({
      ok: false,
      status: 401,
      contentType: 'application/json',
      jsonValue: { ok: false },
    });
    assert.deepEqual(await parseReviewVoteFetchResponse(auth401.response), {
      kind: 'auth',
    });
    assert.equal(auth401.getJsonCalls(), 0);
    assert.equal(auth401.getCancelCalls(), 1);

    for (const badOk of [
      { ok: true, status: 204, contentType: 'application/json' },
      { ok: true, status: 205, contentType: 'application/json' },
      { ok: true, status: 200, contentType: 'text/html; charset=utf-8' },
      { ok: true, status: 200, contentType: null },
      { ok: false, status: 502, contentType: 'text/html' },
      { ok: false, status: 503, contentType: 'text/html' },
    ]) {
      const mock = makeMockResponse({
        ...badOk,
        jsonThrows: true,
      });
      assert.deepEqual(await parseReviewVoteFetchResponse(mock.response), {
        kind: 'error',
        noticeKey: 'voteFailedNotice',
      });
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }

    const html429 = makeMockResponse({
      ok: false,
      status: 429,
      contentType: 'text/html; charset=utf-8',
      jsonThrows: true,
    });
    assert.deepEqual(await parseReviewVoteFetchResponse(html429.response), {
      kind: 'error',
      noticeKey: 'voteRateLimitNotice',
    });
    assert.equal(html429.getJsonCalls(), 0);
    assert.equal(html429.getCancelCalls(), 1);

    const json403 = makeMockResponse({
      ok: false,
      status: 403,
      contentType: 'application/json',
      jsonValue: { ok: false, code: 'VOTER_NOT_ELIGIBLE' },
    });
    assert.deepEqual(await parseReviewVoteFetchResponse(json403.response), {
      kind: 'error',
      noticeKey: 'voteNotEligibleNotice',
    });

    const json429 = makeMockResponse({
      ok: false,
      status: 429,
      contentType: 'application/json',
      jsonValue: { ok: false, error: 'Too many votes' },
    });
    assert.deepEqual(await parseReviewVoteFetchResponse(json429.response), {
      kind: 'error',
      noticeKey: 'voteRateLimitNotice',
    });

    for (const badPayload of [
      { ok: false },
      { ok: true, upvotes: -1, downvotes: 0, reports: 0, helpfulnessWeight: 1 },
      { ok: true, upvotes: 1 },
      [],
      Object.create({
        ok: true,
        upvotes: 1,
        downvotes: 0,
        reports: 0,
        helpfulnessWeight: 1,
      }),
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        jsonValue: badPayload,
      });
      assert.deepEqual(await parseReviewVoteFetchResponse(mock.response), {
        kind: 'error',
        noticeKey: 'voteFailedNotice',
      });
    }

    const throwing200 = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonThrows: true,
    });
    assert.deepEqual(await parseReviewVoteFetchResponse(throwing200.response), {
      kind: 'error',
      noticeKey: 'voteFailedNotice',
    });
    assert.equal(throwing200.getCancelCalls(), 1);

    const aborted = new AbortController();
    aborted.abort();
    const abortedMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        upvotes: 1,
        downvotes: 0,
        reports: 0,
        helpfulnessWeight: 1,
      },
    });
    assert.deepEqual(
      await parseReviewVoteFetchResponse(abortedMock.response, aborted.signal),
      { kind: 'aborted' }
    );
    assert.equal(abortedMock.getJsonCalls(), 0);
    assert.equal(abortedMock.getCancelCalls(), 1);
  });
});

describe('loadMyReviewHints Wave 132 envelope hardening (DOS/Rate#5163)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('rejects 204 and HTML 200 hint responses while cancelling unread bodies', async () => {
    const reviewId = '55555555-5555-4555-8555-555555555555';
    const valuesMock = makeMockResponse({
      ok: true,
      status: 204,
      contentType: 'application/json',
      jsonValue: { values: [{ id: reviewId, score: 90, gaps: [] }] },
    });
    const idsMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'text/html; charset=utf-8',
      jsonThrows: true,
    });

    globalThis.fetch = (async (input: RequestInfo | URL) =>
      String(input).endsWith('/my-values')
        ? (valuesMock.response as unknown as Response)
        : (idsMock.response as unknown as Response)) as typeof fetch;

    const controller = new AbortController();
    let applied:
      | { values: Record<string, unknown>; ownedIds: Set<string> | null }
      | undefined;

    await loadMyReviewHints({
      reviewIdsKey: reviewId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => 'token',
      onApply: (values, ownedIds) => {
        applied = { values, ownedIds };
      },
    });

    assert.equal(valuesMock.getJsonCalls(), 0);
    assert.equal(valuesMock.getCancelCalls(), 1);
    assert.equal(idsMock.getJsonCalls(), 0);
    assert.equal(idsMock.getCancelCalls(), 1);
    assert.deepEqual(applied, { values: {}, ownedIds: null });
  });
});

describe('unmount-safe mutation settlement & localStorage reconciliation (DOS/Rate#5163)', () => {
  function makeMemoryStorage(
    initial: Record<string, string> = {}
  ): ReviewStorageLike & { readonly dump: () => Record<string, string> } {
    const map = new Map<string, string>(Object.entries(initial));
    return {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
      dump: () => Object.fromEntries(map.entries()),
    };
  }

  it('reconciles vote localStorage truthfully after unmount on 200, 401, and 5xx without invoking React state callbacks', async () => {
    const reviewId = VALID_REVIEW.id;
    const otherId = '22222222-2222-4222-8222-222222222222';

    // 1. 200 OK after unmount persists confirmed vote and invokes zero UI callbacks
    const okStorage = makeMemoryStorage({
      rate_review_votes_v1: JSON.stringify({
        [otherId]: 'down',
        [reviewId]: 'up',
      }),
    });
    const guestSetOk = new Set<string>([reviewId]);
    let uiCallsOk = 0;
    const okRes = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        upvotes: 4,
        downvotes: 0,
        reports: 0,
        helpfulnessWeight: 1.25,
      },
    });
    const okOutcome = await settleReviewVoteResponse({
      res: okRes.response,
      reviewId,
      nextAction: 'up',
      optimisticChoice: 'up',
      accountPrevVote: null,
      storage: okStorage,
      isMounted: () => false,
      guestSimulatedIds: guestSetOk,
      onSuccess: () => {
        uiCallsOk += 1;
      },
      onAuth: () => {
        uiCallsOk += 1;
      },
      onRollback: () => {
        uiCallsOk += 1;
      },
    });
    assert.equal(okOutcome.kind, 'ok');
    assert.equal(uiCallsOk, 0);
    assert.equal(guestSetOk.has(reviewId), false);
    assert.deepEqual(JSON.parse(okStorage.getItem('rate_review_votes_v1')!), {
      [otherId]: 'down',
      [reviewId]: 'up',
    });

    // 2. 401 after unmount scrubs optimistic guest vote from localStorage (#4176)
    const authStorage = makeMemoryStorage({
      rate_review_votes_v1: JSON.stringify({
        [otherId]: 'down',
        [reviewId]: 'up',
      }),
    });
    const guestSetAuth = new Set<string>();
    let uiCallsAuth = 0;
    const authRes = makeMockResponse({
      ok: false,
      status: 401,
      contentType: 'application/json',
      jsonValue: { ok: false },
    });
    const authOutcome = await settleReviewVoteResponse({
      res: authRes.response,
      reviewId,
      nextAction: 'up',
      optimisticChoice: 'up',
      accountPrevVote: null,
      storage: authStorage,
      isMounted: () => false,
      guestSimulatedIds: guestSetAuth,
      onSuccess: () => {
        uiCallsAuth += 1;
      },
      onAuth: () => {
        uiCallsAuth += 1;
      },
      onRollback: () => {
        uiCallsAuth += 1;
      },
    });
    assert.equal(authOutcome.kind, 'auth');
    assert.equal(authRes.getCancelCalls(), 1);
    assert.equal(uiCallsAuth, 0);
    assert.equal(guestSetAuth.has(reviewId), true);
    assert.deepEqual(JSON.parse(authStorage.getItem('rate_review_votes_v1')!), {
      [otherId]: 'down',
    });

    // 3. 503 HTML after unmount restores accountPrevVote and cancels unread body
    const errStorage = makeMemoryStorage({
      rate_review_votes_v1: JSON.stringify({
        [otherId]: 'up',
        [reviewId]: 'up',
      }),
    });
    const guestSetErr = new Set<string>();
    let uiCallsErr = 0;
    const errRes = makeMockResponse({
      ok: false,
      status: 503,
      contentType: 'text/html',
      jsonThrows: true,
    });
    const errOutcome = await settleReviewVoteResponse({
      res: errRes.response,
      reviewId,
      nextAction: 'up',
      optimisticChoice: 'up',
      accountPrevVote: 'down',
      storage: errStorage,
      isMounted: () => false,
      guestSimulatedIds: guestSetErr,
      onSuccess: () => {
        uiCallsErr += 1;
      },
      onAuth: () => {
        uiCallsErr += 1;
      },
      onRollback: () => {
        uiCallsErr += 1;
      },
    });
    assert.equal(errOutcome.kind, 'error');
    assert.equal(errRes.getJsonCalls(), 0);
    assert.equal(errRes.getCancelCalls(), 1);
    assert.equal(uiCallsErr, 0);
    assert.deepEqual(JSON.parse(errStorage.getItem('rate_review_votes_v1')!), {
      [otherId]: 'up',
      [reviewId]: 'down',
    });

    // Network-error fallback helper restores null prev vote cleanly
    persistReconciledReviewVote(errStorage, reviewId, null);
    assert.deepEqual(JSON.parse(errStorage.getItem('rate_review_votes_v1')!), {
      [otherId]: 'up',
    });
  });

  it('reconciles local review cache after unmount on create, edit, and delete without invoking React state callbacks', async () => {
    const cacheKey = 'rate_community_reviews_v1_prod-1';
    const otherReview: ReviewItem = {
      ...VALID_REVIEW,
      id: '22222222-2222-4222-8222-222222222222',
      comment: 'Another cached review on this product.',
    };

    // 1. Create settles after unmount -> upserted in localStorage, zero state callbacks
    const createStorage = makeMemoryStorage({
      [cacheKey]: JSON.stringify([otherReview]),
    });
    let createUiCalls = 0;
    const createRes = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true, review: VALID_REVIEW },
    });
    const createOutcome = await settleReviewMutationResponse({
      res: createRes.response,
      mode: 'create',
      cacheKey,
      storage: createStorage,
      isMounted: () => false,
      onAuth: () => {
        createUiCalls += 1;
      },
      onError: () => {
        createUiCalls += 1;
      },
      onSuccess: () => {
        createUiCalls += 1;
      },
    });
    assert.equal(createOutcome.kind, 'ok');
    assert.equal(createUiCalls, 0);
    const createdList = JSON.parse(
      createStorage.getItem(cacheKey)!
    ) as ReviewItem[];
    assert.deepEqual(
      createdList.map((r) => r.id),
      [VALID_REVIEW.id, otherReview.id]
    );

    // 2. Edit settles after unmount -> merged in localStorage, zero state callbacks
    const editedReview: ReviewItem = {
      ...VALID_REVIEW,
      comment: 'Updated comment after one month of use.',
      rating_star: 4,
    };
    let editUiCalls = 0;
    const editRes = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true, review: editedReview },
    });
    const editOutcome = await settleReviewMutationResponse({
      res: editRes.response,
      mode: 'edit',
      cacheKey,
      storage: createStorage,
      isMounted: () => false,
      onAuth: () => {
        editUiCalls += 1;
      },
      onError: () => {
        editUiCalls += 1;
      },
      onSuccess: () => {
        editUiCalls += 1;
      },
    });
    assert.equal(editOutcome.kind, 'ok');
    assert.equal(editUiCalls, 0);
    const editedList = JSON.parse(
      createStorage.getItem(cacheKey)!
    ) as ReviewItem[];
    assert.equal(
      editedList.find((r) => r.id === VALID_REVIEW.id)?.comment,
      'Updated comment after one month of use.'
    );

    // 3. Delete settles after unmount -> removed from localStorage so it never resurrects
    let deleteUiCalls = 0;
    const deleteRes = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true },
    });
    const deleteOutcome = await settleReviewMutationResponse({
      res: deleteRes.response,
      mode: 'delete',
      reviewId: VALID_REVIEW.id,
      cacheKey,
      storage: createStorage,
      isMounted: () => false,
      onAuth: () => {
        deleteUiCalls += 1;
      },
      onError: () => {
        deleteUiCalls += 1;
      },
      onSuccess: () => {
        deleteUiCalls += 1;
      },
    });
    assert.equal(deleteOutcome.kind, 'ok');
    assert.equal(deleteUiCalls, 0);
    const afterDelete = JSON.parse(
      createStorage.getItem(cacheKey)!
    ) as ReviewItem[];
    assert.deepEqual(
      afterDelete.map((r) => r.id),
      [otherReview.id]
    );

    // 4. Failed delete (204) after unmount leaves remaining cache intact and cancels body
    const failedDel = makeMockResponse({
      ok: true,
      status: 204,
      contentType: 'application/json',
    });
    const failedOutcome = await settleReviewMutationResponse({
      res: failedDel.response,
      mode: 'delete',
      reviewId: otherReview.id,
      cacheKey,
      storage: createStorage,
      isMounted: () => false,
      onAuth: () => {
        deleteUiCalls += 1;
      },
      onError: () => {
        deleteUiCalls += 1;
      },
      onSuccess: () => {
        deleteUiCalls += 1;
      },
    });
    assert.equal(failedOutcome.kind, 'error');
    assert.equal(failedDel.getCancelCalls(), 1);
    assert.equal(deleteUiCalls, 0);
    const stillCached = JSON.parse(
      createStorage.getItem(cacheKey)!
    ) as ReviewItem[];
    assert.deepEqual(
      stillCached.map((r) => r.id),
      [otherReview.id]
    );

    // Direct helper smoke check with null storage never throws
    assert.doesNotThrow(() =>
      reconcileStoredLocalReviewsCache(null, cacheKey, {
        kind: 'delete',
        reviewId: otherReview.id,
      })
    );
  });
});

describe('JReviewsSection unmount lifecycle & fetch wiring guards (DOS/Rate#5163)', () => {
  it('wires redirect: error on all 8 fetches, aborts GET fetches on unmount, and settles mutations with mountedRef guards', () => {
    const fetchCalls = extractFetchCallSnippets(jreviewsSrc);
    assert.equal(fetchCalls.length, 8);
    for (const [idx, call] of fetchCalls.entries()) {
      assert.match(
        call,
        /\bredirect\s*:\s*['"]error['"]/,
        `fetch call #${idx + 1} must set redirect: 'error'`
      );
    }

    const readFetchCalls = fetchCalls.filter(
      (call) =>
        call.includes('/my-values') ||
        call.includes('/my-ids') ||
        call.includes('/api/v1/rate/reviews?')
    );
    assert.equal(readFetchCalls.length, 4);
    for (const call of readFetchCalls) {
      assert.match(call, /\bsignal\b/);
    }

    assert.match(jreviewsSrc, /const mountedRef = useRef\(true\);/);
    assert.match(
      jreviewsSrc,
      /mountedRef\.current = false;[\s\S]*?starFetchControllerRef\.current\?\.abort\(\);[\s\S]*?loadMoreControllerRef\.current\?\.abort\(\);/
    );
    assert.doesNotMatch(jreviewsSrc, /[\u2013\u2014]|&mdash;/);
  });
});
