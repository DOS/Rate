import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import {
  loadMyReviewHints,
  resolveNextEditingReviewIdAfterEdit,
  resolveNextReviewDialogIdAfterDelete,
  shouldApplyLegacyEditError,
  shouldSuppressReviewFetchError,
} from '../JReviewsSection';

const jreviewsSrc = readFileSync(
  new URL('../JReviewsSection.tsx', import.meta.url),
  'utf8'
);

function makeMockResponse({
  ok = true,
  status = 200,
  jsonData = {},
  contentType = 'application/json',
}: {
  ok?: boolean;
  status?: number;
  jsonData?: unknown;
  contentType?: string;
} = {}) {
  let cancelCalls = 0;
  let jsonCalls = 0;
  const headers = new Headers();
  headers.set('content-type', contentType);
  const response = {
    ok,
    status,
    headers,
    body: {
      cancel() {
        cancelCalls += 1;
        return Promise.resolve();
      },
    },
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

function extractFunctionBlock(source: string, signature: string): string {
  const start = source.indexOf(signature);
  assert.notEqual(
    start,
    -1,
    `Expected to find ${signature} in JReviewsSection.tsx`
  );
  const openParen = source.indexOf('(', start);
  assert.notEqual(openParen, -1, `Expected parameter list for ${signature}`);
  let parenDepth = 0;
  let afterParams = -1;
  for (let i = openParen; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    else if (source[i] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        afterParams = i + 1;
        break;
      }
    }
  }
  assert.notEqual(afterParams, -1, `Unclosed parameter list for ${signature}`);
  const braceStart = source.indexOf('{', afterParams);
  assert.notEqual(braceStart, -1, `Expected opening brace for ${signature}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i += 1) {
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
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  assert.fail(`Unclosed function block for ${signature}`);
}

describe('JReviewsSection edit/delete race transition helpers (DOS/Rate#5244)', () => {
  it('resolveNextEditingReviewIdAfterEdit only closes when active id matches edited review', () => {
    assert.equal(resolveNextEditingReviewIdAfterEdit('rev-a', 'rev-a'), null);
    assert.equal(
      resolveNextEditingReviewIdAfterEdit('rev-b', 'rev-a'),
      'rev-b'
    );
    assert.equal(resolveNextEditingReviewIdAfterEdit(null, 'rev-a'), null);
    assert.equal(
      resolveNextEditingReviewIdAfterEdit('REV-A', 'rev-a'),
      'REV-A'
    );
  });

  it('resolveNextReviewDialogIdAfterDelete guards delete-confirm and edit dialogs against cross-review races and stale closures', () => {
    // Matching review dialog closes cleanly
    assert.equal(resolveNextReviewDialogIdAfterDelete('rev-a', 'rev-a'), null);
    // Late delete completion for review A leaves review B dialog intact
    assert.equal(
      resolveNextReviewDialogIdAfterDelete('rev-b', 'rev-a'),
      'rev-b'
    );
    // Already closed remains null
    assert.equal(resolveNextReviewDialogIdAfterDelete(null, 'rev-a'), null);

    // Simulate stale closure scenario: edit form for rev-a opens after delete
    // started while editingReviewId was null; functional updater reads latest state
    let latestEditingId: string | null = null;
    latestEditingId = 'rev-a';
    latestEditingId = resolveNextReviewDialogIdAfterDelete(
      latestEditingId,
      'rev-a'
    );
    assert.equal(latestEditingId, null);
  });

  it('shouldApplyLegacyEditError scopes V1 edit errors to the active editing review only', () => {
    assert.equal(shouldApplyLegacyEditError('rev-a', 'rev-a'), true);
    assert.equal(shouldApplyLegacyEditError('rev-b', 'rev-a'), false);
    assert.equal(shouldApplyLegacyEditError(null, 'rev-a'), false);
    assert.equal(shouldApplyLegacyEditError('', ''), false);
    assert.equal(shouldApplyLegacyEditError('', 'rev-a'), false);
  });

  it('shouldSuppressReviewFetchError surfaces unsolicited AbortError when mounted and controller did not abort', () => {
    assert.equal(shouldSuppressReviewFetchError(true, false), false);
    assert.equal(shouldSuppressReviewFetchError(true, true), true);
    assert.equal(shouldSuppressReviewFetchError(false, false), true);
    assert.equal(shouldSuppressReviewFetchError(false, true), true);
  });
});

describe('loadMyReviewHints sibling-rejection unread body cleanup (DOS/Rate#5244)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('cancels /my-values unread response body when /my-ids rejects with a network error', async () => {
    const reviewId = '11111111-1111-4111-8111-111111111111';
    const valuesMock = makeMockResponse({
      jsonData: { values: [{ id: reviewId, score: 92, gaps: [] }] },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/my-values')) {
        return valuesMock.response;
      }
      throw new TypeError('network down on my-ids');
    }) as typeof fetch;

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

    assert.equal(valuesMock.cancelCalls, 1);
    assert.equal(valuesMock.jsonCalls, 0);
    assert.deepEqual(applied, { values: {}, ownedIds: null });
  });

  it('cancels /my-ids unread response body when /my-values rejects with a network error', async () => {
    const reviewId = '22222222-2222-4222-8222-222222222222';
    const idsMock = makeMockResponse({
      jsonData: { ok: true, ids: [reviewId] },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/my-values')) {
        throw new TypeError('network down on my-values');
      }
      return idsMock.response;
    }) as typeof fetch;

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

    assert.equal(idsMock.cancelCalls, 1);
    assert.equal(idsMock.jsonCalls, 0);
    assert.deepEqual(applied, { values: {}, ownedIds: null });
  });

  it('cancels fulfilled sibling response body and skips onApply when AbortController aborts mid-flight', async () => {
    const reviewId = '33333333-3333-4333-8333-333333333333';
    const controller = new AbortController();
    const valuesMock = makeMockResponse({
      jsonData: { values: [{ id: reviewId, score: 85, gaps: [] }] },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/my-values')) {
        return valuesMock.response;
      }
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    }) as typeof fetch;

    let appliedCalls = 0;
    await loadMyReviewHints({
      reviewIdsKey: reviewId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => 'token',
      onApply: () => {
        appliedCalls += 1;
      },
    });

    assert.equal(valuesMock.cancelCalls, 1);
    assert.equal(valuesMock.jsonCalls, 0);
    assert.equal(appliedCalls, 0);
  });

  it('cancels fulfilled sibling response body on unsolicited AbortError and clears stale hints', async () => {
    const reviewId = '44444444-4444-4444-8444-444444444444';
    const controller = new AbortController();
    const idsMock = makeMockResponse({
      jsonData: { ok: true, ids: [reviewId] },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/my-values')) {
        throw new DOMException('Unsolicited abort', 'AbortError');
      }
      return idsMock.response;
    }) as typeof fetch;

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

    assert.equal(controller.signal.aborted, false);
    assert.equal(idsMock.cancelCalls, 1);
    assert.equal(idsMock.jsonCalls, 0);
    assert.deepEqual(applied, { values: {}, ownedIds: null });
  });
});

describe('JReviewsSection source guards for edit/delete races, pre-fetch unmount, and controller cleanup (DOS/Rate#5244)', () => {
  it('guards handleReviewEdited, handleLegacyV1EditSubmit, handleConfirmDelete, and inline cancel buttons', () => {
    assert.match(
      jreviewsSrc,
      /const editingReviewIdRef = useRef<string \| null>\(editingReviewId\);/
    );

    const handleReviewEditedBlock = extractFunctionBlock(
      jreviewsSrc,
      'function handleReviewEdited(updatedRev: ReviewItem)'
    );
    assert.match(
      handleReviewEditedBlock,
      /resolveNextEditingReviewIdAfterEdit\(\s*prev,\s*updatedRev\.id\s*\)/
    );
    assert.doesNotMatch(handleReviewEditedBlock, /setEditingReviewId\(null\)/);

    const handleLegacyV1EditBlock = extractFunctionBlock(
      jreviewsSrc,
      'async function handleLegacyV1EditSubmit(e: React.FormEvent, rev: ReviewItem)'
    );
    assert.match(
      handleLegacyV1EditBlock,
      /shouldApplyLegacyEditError\(editingReviewIdRef\.current,\s*rev\.id\)/
    );
    assert.match(
      handleLegacyV1EditBlock,
      /const headers = await jsonWriteHeaders\(\);\s*if \(!mountedRef\.current\) return;\s*const res = await fetch\(/
    );

    const handleConfirmDeleteBlock = extractFunctionBlock(
      jreviewsSrc,
      'async function handleConfirmDelete(reviewId: string)'
    );
    assert.match(
      handleConfirmDeleteBlock,
      /const headers = await jsonWriteHeaders\(\);\s*if \(!mountedRef\.current\) return;\s*const res = await fetch\(/
    );
    assert.match(
      handleConfirmDeleteBlock,
      /setConfirmDeleteReviewId\(\(prev\) =>\s*resolveNextReviewDialogIdAfterDelete\(prev,\s*reviewId\)\s*\)/
    );
    assert.match(
      handleConfirmDeleteBlock,
      /setEditingReviewId\(\(prev\) =>\s*resolveNextReviewDialogIdAfterDelete\(prev,\s*reviewId\)\s*\)/
    );
    assert.doesNotMatch(
      handleConfirmDeleteBlock,
      /setConfirmDeleteReviewId\(null\)/
    );
    assert.doesNotMatch(
      handleConfirmDeleteBlock,
      /if \(editingReviewId === reviewId\)/
    );

    // Inline cancel controls are scoped to rev.id (no unconditional null resets in JSX)
    assert.match(
      jreviewsSrc,
      /isEditingThis\s*\?\s*closeEditingReview\(rev\.id\)\s*:\s*startEditingReview\(rev\)/
    );
    assert.match(
      jreviewsSrc,
      /onCancel=\{\(\) => closeEditingReview\(rev\.id\)\}/
    );
    assert.match(
      jreviewsSrc,
      /onClick=\{\(\) => closeEditingReview\(rev\.id\)\}[\s\S]*?data-testid="review-edit-cancel-btn"/
    );
    assert.match(
      jreviewsSrc,
      /resolveNextReviewDialogIdAfterDelete\(prev,\s*rev\.id\)[\s\S]*?data-testid="review-delete-cancel-btn"/
    );
    assert.doesNotMatch(jreviewsSrc, /setEditingReviewId\(null\)/);
  });

  it('guards handleVote and handleSubmitCommunityReview after awaiting headers/token before issuing fetch', () => {
    const handleVoteBlock = extractFunctionBlock(
      jreviewsSrc,
      'async function handleVote('
    );
    assert.match(
      handleVoteBlock,
      /const bearerToken = await getBrowserAccessToken\(\);\s*if \(!mountedRef\.current\) \{\s*guestSimulatedVotesRef\.current\.delete\(reviewId\);\s*persistReconciledReviewVote\([\s\S]*?accountPrevVote[\s\S]*?\);\s*return;\s*\}/
    );

    const handleSubmitBlock = extractFunctionBlock(
      jreviewsSrc,
      'async function handleSubmitCommunityReview(e: React.FormEvent)'
    );
    assert.match(
      handleSubmitBlock,
      /const headers = await jsonWriteHeaders\(\);\s*if \(!mountedRef\.current\) return;\s*const res = await fetch\(/
    );
  });

  it('hardens fetchStarSlice and handleLoadMoreReviews against unsolicited AbortError and clears controller refs in finally', () => {
    const fetchStarSliceBlock = extractFunctionBlock(
      jreviewsSrc,
      'async function fetchStarSlice(star: ReviewStarTier)'
    );
    assert.match(
      fetchStarSliceBlock,
      /shouldSuppressReviewFetchError\(\s*mountedRef\.current,\s*controller\.signal\.aborted\s*\)/
    );
    assert.doesNotMatch(fetchStarSliceBlock, /\bisAbortError\b/);
    assert.match(
      fetchStarSliceBlock,
      /if \(starFetchControllerRef\.current === controller\) \{\s*starFetchControllerRef\.current = null;/
    );

    const handleLoadMoreBlock = extractFunctionBlock(
      jreviewsSrc,
      'async function handleLoadMoreReviews(advanceToPage?: number)'
    );
    assert.match(
      handleLoadMoreBlock,
      /shouldSuppressReviewFetchError\(\s*mountedRef\.current,\s*controller\.signal\.aborted\s*\)/
    );
    assert.doesNotMatch(handleLoadMoreBlock, /\bisAbortError\b/);
    assert.match(
      handleLoadMoreBlock,
      /if \(loadMoreControllerRef\.current === controller\) \{\s*loadMoreControllerRef\.current = null;/
    );
  });

  it('uses Promise.allSettled in loadMyReviewHints and keeps zero em/en-dashes', () => {
    const loadHintsBlock = extractFunctionBlock(
      jreviewsSrc,
      'export async function loadMyReviewHints('
    );
    assert.match(loadHintsBlock, /await Promise\.allSettled\(\[/);
    assert.doesNotMatch(jreviewsSrc, /[\u2013\u2014]|&mdash;/);
  });
});
