import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, test } from 'node:test';
import {
  cancelUnreadResponseBody,
  loadMyReviewHints,
  readJsonOrCancelBody,
} from '../JReviewsSection';

const jreviewsSrc = readFileSync(
  new URL('../JReviewsSection.tsx', import.meta.url),
  'utf8'
);
const reviewFormV2Src = readFileSync(
  new URL('../ReviewFormV2.tsx', import.meta.url),
  'utf8'
);

/** Extracts full `fetch(...)` call substrings using balanced parentheses. */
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

function makeMockResponse({
  ok,
  status,
  jsonData,
  contentType = 'application/json',
  cancelRejects = false,
  hasBody = true,
}: {
  ok: boolean;
  status: number;
  jsonData?: unknown;
  contentType?: string | null;
  cancelRejects?: boolean;
  hasBody?: boolean;
}) {
  let cancelCalls = 0;
  let jsonCalls = 0;
  const headers = new Headers();
  if (contentType !== null) {
    headers.set('content-type', contentType);
  }
  const response = {
    ok,
    status,
    headers,
    body: hasBody
      ? {
          cancel() {
            cancelCalls += 1;
            return cancelRejects
              ? Promise.reject(new Error('stream already closed'))
              : Promise.resolve();
          },
        }
      : null,
    async json() {
      jsonCalls += 1;
      return jsonData;
    },
  } as unknown as Response;

  return {
    response,
    get cancelCalls() {
      return cancelCalls;
    },
    get jsonCalls() {
      return jsonCalls;
    },
  };
}

describe('reviews fetch hardening source guards', () => {
  test('every fetch call in JReviewsSection.tsx and ReviewFormV2.tsx passes redirect: "error"', () => {
    const jreviewsCalls = extractFetchCallSnippets(jreviewsSrc);
    assert.equal(
      jreviewsCalls.length,
      8,
      `Expected 8 fetch() calls in JReviewsSection.tsx, found ${jreviewsCalls.length}`
    );
    for (const [idx, call] of jreviewsCalls.entries()) {
      assert.match(
        call,
        /\bredirect\s*:\s*['"]error['"]/,
        `JReviewsSection.tsx fetch call #${idx + 1} must set redirect: 'error':\n${call}`
      );
    }

    const formCalls = extractFetchCallSnippets(reviewFormV2Src);
    assert.equal(
      formCalls.length,
      2,
      `Expected 2 fetch() calls in ReviewFormV2.tsx, found ${formCalls.length}`
    );
    for (const [idx, call] of formCalls.entries()) {
      assert.match(
        call,
        /\bredirect\s*:\s*['"]error['"]/,
        `ReviewFormV2.tsx fetch call #${idx + 1} must set redirect: 'error':\n${call}`
      );
    }
  });

  test('my-values / my-ids useEffect creates an AbortController and aborts it on cleanup', () => {
    assert.match(
      jreviewsSrc,
      /useEffect\(\(\) => \{\s*const controller = new AbortController\(\);\s*void loadMyReviewHints\(\{[\s\S]*?signal:\s*controller\.signal,[\s\S]*?return \(\) => \{\s*controller\.abort\(\);\s*\};\s*\}, \[reviewIdsKey\]\);/,
      'my-values / my-ids useEffect must pass controller.signal and call controller.abort() on cleanup'
    );
    const myValueCall = extractFetchCallSnippets(jreviewsSrc).find((c) =>
      c.includes('/api/v1/rate/reviews/my-values')
    );
    const myIdsCall = extractFetchCallSnippets(jreviewsSrc).find((c) =>
      c.includes('/api/v1/rate/reviews/my-ids')
    );
    assert.ok(myValueCall && /\bsignal\b/.test(myValueCall));
    assert.ok(myIdsCall && /\bsignal\b/.test(myIdsCall));
  });

  test('unread non-OK responses cancel response body streams in both components', () => {
    assert.match(
      jreviewsSrc,
      /export async function readJsonOrCancelBody[\s\S]*?cancelUnreadResponseBody\(res\);/
    );
    assert.match(
      jreviewsSrc,
      /export async function parseReviewListFetchResponse[\s\S]*?cancelUnreadResponseBody\(res\);/
    );
    assert.match(
      jreviewsSrc,
      /export async function parseReviewMutationFetchResponse[\s\S]*?cancelUnreadResponseBody\(res\);/
    );
    assert.match(
      jreviewsSrc,
      /export async function parseReviewVoteFetchResponse[\s\S]*?cancelUnreadResponseBody\(res\);/
    );
    assert.match(
      jreviewsSrc,
      /async function fetchStarSlice[\s\S]*?parseReviewListFetchResponse\(res,\s*controller\.signal\)/
    );
    assert.match(
      jreviewsSrc,
      /async function handleLoadMoreReviews[\s\S]*?parseReviewListFetchResponse\(res,\s*controller\.signal\)/
    );
    assert.match(
      jreviewsSrc,
      /async function handleVote[\s\S]*?settleReviewVoteResponse\(\{/
    );
    assert.match(
      jreviewsSrc,
      /async function handleSubmitCommunityReview[\s\S]*?settleReviewMutationResponse\(\{[\s\S]*?mode:\s*'create',/
    );
    assert.match(
      jreviewsSrc,
      /async function handleLegacyV1EditSubmit[\s\S]*?settleReviewMutationResponse\(\{[\s\S]*?mode:\s*'edit',/
    );
    assert.match(
      jreviewsSrc,
      /async function handleConfirmDelete[\s\S]*?settleReviewMutationResponse\(\{[\s\S]*?mode:\s*'delete',/
    );
    assert.match(
      reviewFormV2Src,
      /const status = readSafeHttpStatus\(res\);\s*if \(status === 401\) \{\s*cancelUnreadResponseBody\(res\);\s*setSubmitError/
    );
  });
});

describe('cancelUnreadResponseBody and readJsonOrCancelBody', () => {
  test('cancelUnreadResponseBody cancels body safely including null or rejecting streams', async () => {
    const okMock = makeMockResponse({ ok: false, status: 500 });
    cancelUnreadResponseBody(okMock.response);
    assert.equal(okMock.cancelCalls, 1);

    const rejectingMock = makeMockResponse({
      ok: false,
      status: 500,
      cancelRejects: true,
    });
    cancelUnreadResponseBody(rejectingMock.response);
    assert.equal(rejectingMock.cancelCalls, 1);

    const noBodyMock = makeMockResponse({
      ok: false,
      status: 401,
      hasBody: false,
    });
    assert.doesNotThrow(() => cancelUnreadResponseBody(noBodyMock.response));
  });

  test('readJsonOrCancelBody cancels unread body on non-OK responses without calling json()', async () => {
    const failed = makeMockResponse({
      ok: false,
      status: 429,
      jsonData: { error: 'rate limited' },
    });
    const parsedFailed = await readJsonOrCancelBody(failed.response);
    assert.equal(parsedFailed, null);
    assert.equal(failed.cancelCalls, 1);
    assert.equal(failed.jsonCalls, 0);

    const succeeded = makeMockResponse({
      ok: true,
      status: 200,
      jsonData: { ok: true },
    });
    const parsedOk = await readJsonOrCancelBody<{ ok: boolean }>(
      succeeded.response
    );
    assert.deepEqual(parsedOk, { ok: true });
    assert.equal(succeeded.cancelCalls, 0);
    assert.equal(succeeded.jsonCalls, 1);
  });
});

describe('loadMyReviewHints AbortController and response handling', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('passes signal and redirect: error to both endpoints and applies valid responses', async () => {
    const reviewId = '11111111-1111-4111-8111-111111111111';
    const seenCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const valuesMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonData: {
        values: [{ id: reviewId, score: 88, gaps: ['criteria'] }],
      },
    });
    const idsMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonData: { ok: true, ids: [reviewId] },
    });

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url = String(input);
      seenCalls.push({ url, init });
      return url.endsWith('/my-values')
        ? valuesMock.response
        : idsMock.response;
    }) as typeof fetch;

    const controller = new AbortController();
    let applied:
      | { values: Record<string, unknown>; ownedIds: Set<string> | null }
      | undefined;

    await loadMyReviewHints({
      reviewIdsKey: reviewId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => 'test-token',
      onApply: (values, ownedIds) => {
        applied = { values, ownedIds };
      },
    });

    assert.equal(seenCalls.length, 2);
    for (const call of seenCalls) {
      assert.equal(call.init?.redirect, 'error');
      assert.ok(call.init?.signal instanceof AbortSignal);
    }
    assert.equal(valuesMock.cancelCalls, 0);
    assert.equal(idsMock.cancelCalls, 0);
    assert.deepEqual(applied?.values, {
      [reviewId]: { score: 88, gaps: ['criteria'] },
    });
    assert.deepEqual([...(applied?.ownedIds ?? [])], [reviewId]);
  });

  test('cancels body streams on non-OK responses without throwing', async () => {
    const reviewId = '22222222-2222-4222-8222-222222222222';
    const valuesMock = makeMockResponse({ ok: false, status: 500 });
    const idsMock = makeMockResponse({ ok: false, status: 401 });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      return String(input).endsWith('/my-values')
        ? valuesMock.response
        : idsMock.response;
    }) as typeof fetch;

    const controller = new AbortController();
    let appliedCount = 0;

    await loadMyReviewHints({
      reviewIdsKey: reviewId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => 'test-token',
      onApply: () => {
        appliedCount += 1;
      },
    });

    assert.equal(valuesMock.cancelCalls, 1);
    assert.equal(valuesMock.jsonCalls, 0);
    assert.equal(idsMock.cancelCalls, 1);
    assert.equal(idsMock.jsonCalls, 0);
    assert.equal(appliedCount, 1);
  });

  test('ignores AbortError cleanly on unmount/cleanup without throwing or applying state', async () => {
    const reviewId = '33333333-3333-4333-8333-333333333333';
    const controller = new AbortController();

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            reject(
              new DOMException('The operation was aborted.', 'AbortError')
            );
          },
          { once: true }
        );
      });
    }) as typeof fetch;

    let appliedCount = 0;
    const runPromise = loadMyReviewHints({
      reviewIdsKey: reviewId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => 'test-token',
      onApply: () => {
        appliedCount += 1;
      },
    });

    await Promise.resolve();
    controller.abort();
    await runPromise;

    assert.equal(appliedCount, 0);
  });

  test('cancels resolved response bodies if signal aborts before JSON parsing', async () => {
    const reviewId = '44444444-4444-4444-8444-444444444444';
    const controller = new AbortController();
    const valuesMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonData: { values: [] },
    });
    const idsMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonData: { ok: true, ids: [] },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      controller.abort();
      return String(input).endsWith('/my-values')
        ? valuesMock.response
        : idsMock.response;
    }) as typeof fetch;

    let appliedCount = 0;
    await loadMyReviewHints({
      reviewIdsKey: reviewId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => 'test-token',
      onApply: () => {
        appliedCount += 1;
      },
    });

    assert.equal(valuesMock.cancelCalls, 1);
    assert.equal(valuesMock.jsonCalls, 0);
    assert.equal(idsMock.cancelCalls, 1);
    assert.equal(idsMock.jsonCalls, 0);
    assert.equal(appliedCount, 0);
  });
});
