import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { BaitReportReason } from '@/lib/merchant-bait-signals';
import {
  applyBaitReportPrefetchResult,
  runBaitReportSubmit,
  shouldRestartBaitReportPrefetch,
  startBaitReportPrefetch,
  type BaitReportRequestRefs,
  type BaitReportSubmitOutcome,
  type ExistingReportState,
} from '../BaitPriceReportModal';

const here = dirname(fileURLToPath(import.meta.url));
const modalPath = join(here, '..', 'BaitPriceReportModal.tsx');

const MERCHANT_ID = '22222222-2222-4222-8222-222222222222';
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333';

const ACTIVE_REPORT_ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  merchant_id: MERCHANT_ID,
  product_id: PRODUCT_ID,
  status: 'active',
  reason: 'messaged_out_of_stock',
  quoted_price_vnd: 17_500_000,
} as const;

const DISMISSED_REPORT_ROW = {
  id: '44444444-4444-4444-8444-444444444444',
  merchant_id: MERCHANT_ID,
  product_id: PRODUCT_ID,
  status: 'dismissed',
  reason: 'bait_switch_model',
  quoted_price_vnd: null,
} as const;

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeJsonResponse(
  status: number,
  body: unknown,
  contentType = 'application/json; charset=utf-8'
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': contentType },
  });
}

function makeHarness() {
  const refs: BaitReportRequestRefs = {
    mountedRef: { current: true },
    prefetchAbortRef: { current: null },
    submitAbortRef: { current: null },
    submittingRef: { current: false },
    prefetchResolvedRef: { current: false },
    targetSeqRef: { current: 1 },
    requestSeqRef: { current: 0 },
  };

  let existing: ExistingReportState | null = null;
  let reason: BaitReportReason = 'messaged_out_of_stock';
  let quotedPriceInput = '';
  let note = '';
  let submitting = false;
  let feedback: { kind: 'success' | 'error' | 'auth'; message: string } | null =
    null;

  let setExistingCalls = 0;
  let setReasonCalls = 0;
  let setQuotedPriceInputCalls = 0;
  let setFeedbackCalls = 0;

  return {
    refs,
    getState: () => ({
      existing,
      reason,
      quotedPriceInput,
      note,
      submitting,
      feedback,
    }),
    getCounts: () => ({
      setExistingCalls,
      setReasonCalls,
      setQuotedPriceInputCalls,
      setFeedbackCalls,
    }),
    editUserInputs: (next: {
      reason?: BaitReportReason;
      quotedPriceInput?: string;
      note?: string;
    }) => {
      if (next.reason !== undefined) reason = next.reason;
      if (next.quotedPriceInput !== undefined) {
        quotedPriceInput = next.quotedPriceInput;
      }
      if (next.note !== undefined) note = next.note;
    },
    setExisting: (
      next:
        | ExistingReportState
        | null
        | ((prev: ExistingReportState | null) => ExistingReportState | null)
    ) => {
      setExistingCalls += 1;
      existing = typeof next === 'function' ? next(existing) : next;
    },
    setReason: (next: BaitReportReason) => {
      setReasonCalls += 1;
      reason = next;
    },
    setQuotedPriceInput: (next: string) => {
      setQuotedPriceInputCalls += 1;
      quotedPriceInput = next;
    },
    setSubmitting: (next: boolean) => {
      submitting = next;
    },
    setFeedback: (
      next: { kind: 'success' | 'error' | 'auth'; message: string } | null
    ) => {
      setFeedbackCalls += 1;
      feedback = next;
    },
    t: (key: string) => `t:${key}`,
  };
}

describe('shouldRestartBaitReportPrefetch pure decision helper (DOS/Rate#5172)', () => {
  it('returns true only when non-stale, non-success outcome occurs with unresolved prefetch', () => {
    const restartOutcomes: ReadonlyArray<BaitReportSubmitOutcome> = [
      { kind: 'error', messageKey: 'baitReportRateLimitError' },
      { kind: 'error', messageKey: 'baitReportGenericError' },
      { kind: 'error', messageKey: 'baitReportDismissedError' },
      { kind: 'error', messageKey: 'baitReportEligibilityError' },
      { kind: 'auth', messageKey: 'baitReportAuthRequired' },
    ];

    for (const outcome of restartOutcomes) {
      assert.equal(
        shouldRestartBaitReportPrefetch({
          outcome,
          prefetchWasUnresolved: true,
          prefetchResolved: false,
          isStale: false,
        }),
        true,
        `must restart for ${outcome.kind}/${outcome.messageKey}`
      );
    }
  });

  it('returns false on success, null outcome, stale submit, or already-resolved prefetch', () => {
    const successReport: BaitReportSubmitOutcome = {
      kind: 'success',
      messageKey: 'baitReportSubmittedSuccess',
      report: null,
    };
    const successRetract: BaitReportSubmitOutcome = {
      kind: 'success',
      messageKey: 'baitReportRetractedSuccess',
      report: null,
    };
    const errorOutcome: BaitReportSubmitOutcome = {
      kind: 'error',
      messageKey: 'baitReportRateLimitError',
    };

    assert.equal(
      shouldRestartBaitReportPrefetch({
        outcome: successReport,
        prefetchWasUnresolved: true,
        prefetchResolved: false,
        isStale: false,
      }),
      false
    );
    assert.equal(
      shouldRestartBaitReportPrefetch({
        outcome: successRetract,
        prefetchWasUnresolved: true,
        prefetchResolved: false,
        isStale: false,
      }),
      false
    );
    assert.equal(
      shouldRestartBaitReportPrefetch({
        outcome: null,
        prefetchWasUnresolved: true,
        prefetchResolved: false,
        isStale: false,
      }),
      false
    );
    assert.equal(
      shouldRestartBaitReportPrefetch({
        outcome: errorOutcome,
        prefetchWasUnresolved: true,
        prefetchResolved: false,
        isStale: true,
      }),
      false
    );
    assert.equal(
      shouldRestartBaitReportPrefetch({
        outcome: errorOutcome,
        prefetchWasUnresolved: false,
        prefetchResolved: true,
        isStale: false,
      }),
      false
    );
    assert.equal(
      shouldRestartBaitReportPrefetch({
        outcome: errorOutcome,
        prefetchWasUnresolved: true,
        prefetchResolved: true,
        isStale: false,
      }),
      false
    );
  });
});

describe('applyBaitReportPrefetchResult hydration vs existing-only mode (DOS/Rate#5172)', () => {
  it('hydrates existing, reason, and quotedPriceInput when hydrateForm is true', () => {
    const h = makeHarness();
    applyBaitReportPrefetchResult(
      {
        status: 'active',
        reason: 'quoted_higher_price',
        quoted_price_vnd: 19_200_000,
      },
      {
        hydrateForm: true,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
      }
    );

    assert.deepEqual(h.getState().existing, {
      status: 'active',
      reason: 'quoted_higher_price',
      quoted_price_vnd: 19_200_000,
    });
    assert.equal(h.getState().reason, 'quoted_higher_price');
    assert.equal(h.getState().quotedPriceInput, '19200000');
    assert.equal(h.getCounts().setExistingCalls, 1);
    assert.equal(h.getCounts().setReasonCalls, 1);
    assert.equal(h.getCounts().setQuotedPriceInputCalls, 1);
  });

  it('updates only existing when hydrateForm is false, leaving user-edited fields untouched', () => {
    const h = makeHarness();
    h.editUserInputs({
      reason: 'quoted_higher_price',
      quotedPriceInput: '21500000',
      note: 'Store quoted 21.5M on chat',
    });

    applyBaitReportPrefetchResult(
      {
        status: 'active',
        reason: 'messaged_out_of_stock',
        quoted_price_vnd: 17_500_000,
      },
      {
        hydrateForm: false,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
      }
    );

    assert.deepEqual(h.getState().existing, {
      status: 'active',
      reason: 'messaged_out_of_stock',
      quoted_price_vnd: 17_500_000,
    });
    assert.equal(h.getState().reason, 'quoted_higher_price');
    assert.equal(h.getState().quotedPriceInput, '21500000');
    assert.equal(h.getState().note, 'Store quoted 21.5M on chat');
    assert.equal(h.getCounts().setExistingCalls, 1);
    assert.equal(h.getCounts().setReasonCalls, 0);
    assert.equal(h.getCounts().setQuotedPriceInputCalls, 0);
  });
});

describe('BaitPriceReportModal post-error prefetch recovery lifecycle (DOS/Rate#5172)', () => {
  it('restarts prefetch in existing-only mode after 429/503/403/network/malformed-2xx without clobbering user inputs or feedback', async () => {
    const scenarios: ReadonlyArray<{
      readonly label: string;
      readonly makePostResponse: () => Promise<Response>;
      readonly recoveredRow:
        typeof ACTIVE_REPORT_ROW | typeof DISMISSED_REPORT_ROW;
      readonly expectedFeedback: {
        readonly kind: 'error';
        readonly message: string;
      };
    }> = [
      {
        label: '429 rate limited restores active report',
        makePostResponse: async () =>
          makeJsonResponse(429, { ok: false, code: 'RATE_LIMITED' }),
        recoveredRow: ACTIVE_REPORT_ROW,
        expectedFeedback: {
          kind: 'error',
          message: 't:baitReportRateLimitError',
        },
      },
      {
        label: '503 service unavailable restores active report',
        makePostResponse: async () =>
          makeJsonResponse(503, { ok: false, code: 'SERVICE_UNAVAILABLE' }),
        recoveredRow: ACTIVE_REPORT_ROW,
        expectedFeedback: {
          kind: 'error',
          message: 't:baitReportGenericError',
        },
      },
      {
        label: '403 REPORT_DISMISSED restores dismissed report',
        makePostResponse: async () =>
          makeJsonResponse(403, { ok: false, code: 'REPORT_DISMISSED' }),
        recoveredRow: DISMISSED_REPORT_ROW,
        expectedFeedback: {
          kind: 'error',
          message: 't:baitReportDismissedError',
        },
      },
      {
        label: 'network error restores active report',
        makePostResponse: async () => {
          throw new TypeError('Failed to fetch');
        },
        recoveredRow: ACTIVE_REPORT_ROW,
        expectedFeedback: {
          kind: 'error',
          message: 't:baitReportGenericError',
        },
      },
      {
        label: 'malformed 2xx envelope restores active report',
        makePostResponse: async () =>
          makeJsonResponse(200, { ok: true, data: {} }),
        recoveredRow: ACTIVE_REPORT_ROW,
        expectedFeedback: {
          kind: 'error',
          message: 't:baitReportGenericError',
        },
      },
    ];

    for (const scenario of scenarios) {
      const h = makeHarness();
      const initialGetDeferred = createDeferred<Response>();
      let getCalls = 0;
      let postCalls = 0;
      let initialGetSignal: AbortSignal | undefined;
      let restartObservedSubmittingRef: boolean | null = null;
      let restartObservedSubmittingState: boolean | null = null;

      const fetchImpl = (async (_input, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          getCalls += 1;
          if (getCalls === 1) {
            initialGetSignal = init?.signal ?? undefined;
            return initialGetDeferred.promise;
          }
          // Lock must already be released before restarted prefetch fires
          restartObservedSubmittingRef = h.refs.submittingRef.current;
          restartObservedSubmittingState = h.getState().submitting;
          return makeJsonResponse(200, {
            ok: true,
            data: { report: scenario.recoveredRow },
          });
        }
        postCalls += 1;
        return scenario.makePostResponse();
      }) as typeof fetch;

      // 1. Initial prefetch starts and stays in flight
      const initialPrefetch = startBaitReportPrefetch({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        targetSeq: 1,
        hydrateForm: true,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });

      // 2. User edits form inputs before initial prefetch completes
      h.editUserInputs({
        reason: 'quoted_higher_price',
        quotedPriceInput: '22500000',
        note: 'User edited note before submit',
      });

      // 3. Submit aborts in-flight initial prefetch and fails
      const { restartedPrefetch } = await runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: 18_000_000,
        action: 'report',
        reason: h.getState().reason,
        quotedPriceInput: h.getState().quotedPriceInput,
        note: h.getState().note,
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });

      assert.equal(
        initialGetSignal?.aborted,
        true,
        `${scenario.label}: initial prefetch must be aborted on submit`
      );
      assert.ok(
        restartedPrefetch,
        `${scenario.label}: failed submit must restart prefetch`
      );
      assert.equal(
        restartObservedSubmittingRef,
        false,
        `${scenario.label}: submittingRef must be released before restart`
      );
      assert.equal(
        restartObservedSubmittingState,
        false,
        `${scenario.label}: submitting UI state must be released before restart`
      );

      // Resolve aborted initial GET late to verify it cannot clobber anything
      initialGetDeferred.resolve(
        makeJsonResponse(200, {
          ok: true,
          data: {
            report: {
              ...ACTIVE_REPORT_ROW,
              reason: 'bait_switch_model',
              quoted_price_vnd: 99_999_999,
            },
          },
        })
      );
      await initialPrefetch.promise;
      await restartedPrefetch.promise;

      assert.equal(getCalls, 2, `${scenario.label}: expected 2 GET calls`);
      assert.equal(postCalls, 1, `${scenario.label}: expected 1 POST call`);
      assert.equal(h.refs.prefetchResolvedRef.current, true);
      assert.deepEqual(h.getState().existing, {
        status: scenario.recoveredRow.status,
        reason: scenario.recoveredRow.reason,
        quoted_price_vnd: scenario.recoveredRow.quoted_price_vnd,
      });
      // User inputs and submit feedback remain untouched
      assert.equal(h.getState().reason, 'quoted_higher_price');
      assert.equal(h.getState().quotedPriceInput, '22500000');
      assert.equal(h.getState().note, 'User edited note before submit');
      assert.deepEqual(h.getState().feedback, scenario.expectedFeedback);
      assert.equal(h.getCounts().setReasonCalls, 0);
      assert.equal(h.getCounts().setQuotedPriceInputCalls, 0);
    }
  });

  it('restarts prefetch after 401 auth failure and preserves auth feedback if GET also returns 401', async () => {
    const h = makeHarness();
    const initialGetDeferred = createDeferred<Response>();
    let getCalls = 0;
    let secondGetCancelled = 0;

    const fetchImpl = (async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        getCalls += 1;
        if (getCalls === 1) {
          return initialGetDeferred.promise;
        }
        return {
          ok: false,
          status: 401,
          headers: { get: () => 'application/json' },
          body: {
            cancel: async () => {
              secondGetCancelled += 1;
            },
          },
          json: async () => ({ ok: false }),
        } as unknown as Response;
      }
      return makeJsonResponse(401, { ok: false, code: 'UNAUTHORIZED' });
    }) as typeof fetch;

    const initialPrefetch = startBaitReportPrefetch({
      refs: h.refs,
      merchantId: MERCHANT_ID,
      productId: PRODUCT_ID,
      targetSeq: 1,
      hydrateForm: true,
      setExisting: h.setExisting,
      setReason: h.setReason,
      setQuotedPriceInput: h.setQuotedPriceInput,
      fetchImpl,
    });

    h.editUserInputs({
      reason: 'bait_switch_model',
      note: 'Kept during auth error',
    });

    const { restartedPrefetch } = await runBaitReportSubmit({
      refs: h.refs,
      merchantId: MERCHANT_ID,
      productId: PRODUCT_ID,
      listedPriceVnd: null,
      action: 'report',
      reason: h.getState().reason,
      quotedPriceInput: '',
      note: h.getState().note,
      t: h.t,
      setSubmitting: h.setSubmitting,
      setFeedback: h.setFeedback,
      setExisting: h.setExisting,
      setReason: h.setReason,
      setQuotedPriceInput: h.setQuotedPriceInput,
      fetchImpl,
    });

    assert.ok(restartedPrefetch);
    initialGetDeferred.reject(new DOMException('Aborted', 'AbortError'));
    await initialPrefetch.promise;
    await restartedPrefetch.promise;

    assert.equal(getCalls, 2);
    assert.equal(secondGetCancelled, 1);
    assert.equal(h.refs.prefetchResolvedRef.current, false);
    assert.deepEqual(h.getState().feedback, {
      kind: 'auth',
      message: 't:baitReportAuthRequired',
    });
    assert.equal(h.getState().reason, 'bait_switch_model');
    assert.equal(h.getState().note, 'Kept during auth error');
  });

  it('restarts prefetch when initial prefetch failed earlier (non-ok) and a later submit fails', async () => {
    const h = makeHarness();
    let getCalls = 0;

    const fetchImpl = (async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        getCalls += 1;
        if (getCalls === 1) {
          return makeJsonResponse(503, { ok: false });
        }
        return makeJsonResponse(200, {
          ok: true,
          data: { report: ACTIVE_REPORT_ROW },
        });
      }
      return makeJsonResponse(429, { ok: false });
    }) as typeof fetch;

    const initialPrefetch = startBaitReportPrefetch({
      refs: h.refs,
      merchantId: MERCHANT_ID,
      productId: PRODUCT_ID,
      targetSeq: 1,
      hydrateForm: true,
      setExisting: h.setExisting,
      setReason: h.setReason,
      setQuotedPriceInput: h.setQuotedPriceInput,
      fetchImpl,
    });
    await initialPrefetch.promise;

    assert.equal(h.refs.prefetchResolvedRef.current, false);
    assert.equal(h.getState().existing, null);

    h.editUserInputs({ reason: 'bait_switch_model' });

    const { restartedPrefetch } = await runBaitReportSubmit({
      refs: h.refs,
      merchantId: MERCHANT_ID,
      productId: PRODUCT_ID,
      listedPriceVnd: null,
      action: 'report',
      reason: h.getState().reason,
      quotedPriceInput: '',
      note: '',
      t: h.t,
      setSubmitting: h.setSubmitting,
      setFeedback: h.setFeedback,
      setExisting: h.setExisting,
      setReason: h.setReason,
      setQuotedPriceInput: h.setQuotedPriceInput,
      fetchImpl,
    });

    assert.ok(restartedPrefetch);
    await restartedPrefetch.promise;

    assert.equal(getCalls, 2);
    assert.equal(h.refs.prefetchResolvedRef.current, true);
    assert.equal(h.getState().existing?.status, 'active');
    assert.equal(h.getState().reason, 'bait_switch_model');
  });

  it('does NOT trigger redundant restart prefetch when submit succeeds or initial prefetch already succeeded', async () => {
    // Case A: Submit succeeds after aborting in-flight prefetch -> no restart GET
    {
      const h = makeHarness();
      const initialGetDeferred = createDeferred<Response>();
      let getCalls = 0;

      const fetchImpl = (async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCalls += 1;
          return initialGetDeferred.promise;
        }
        return makeJsonResponse(200, {
          ok: true,
          data: { status: 'active', report: ACTIVE_REPORT_ROW, changed: true },
        });
      }) as typeof fetch;

      const initialPrefetch = startBaitReportPrefetch({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        targetSeq: 1,
        hydrateForm: true,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });

      const { restartedPrefetch } = await runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: 18_000_000,
        action: 'report',
        reason: 'messaged_out_of_stock',
        quotedPriceInput: '',
        note: '',
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });

      assert.equal(restartedPrefetch, null);
      assert.equal(getCalls, 1);
      assert.equal(h.getState().existing?.status, 'active');
      assert.deepEqual(h.getState().feedback, {
        kind: 'success',
        message: 't:baitReportSubmittedSuccess',
      });

      initialGetDeferred.reject(new DOMException('Aborted', 'AbortError'));
      await initialPrefetch.promise;
    }

    // Case B: Initial uninterrupted prefetch succeeds (even with report: null) -> failed submit does NOT restart GET
    {
      const h = makeHarness();
      let getCalls = 0;

      const fetchImpl = (async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCalls += 1;
          return makeJsonResponse(200, { ok: true, data: { report: null } });
        }
        return makeJsonResponse(429, { ok: false });
      }) as typeof fetch;

      const initialPrefetch = startBaitReportPrefetch({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        targetSeq: 1,
        hydrateForm: true,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });
      await initialPrefetch.promise;

      assert.equal(h.refs.prefetchResolvedRef.current, true);

      const { restartedPrefetch } = await runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: null,
        action: 'report',
        reason: 'messaged_out_of_stock',
        quotedPriceInput: '',
        note: '',
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });

      assert.equal(restartedPrefetch, null);
      assert.equal(getCalls, 1);
    }
  });

  it('aborts restarted prefetch cleanly on second submit, target change, and modal unmount without stale writes', async () => {
    // Subcase 1: Second submit aborts in-flight restarted prefetch and cancels its unread body
    {
      const h = makeHarness();
      const initialGetDeferred = createDeferred<Response>();
      const restartedGetDeferred = createDeferred<Response>();
      let getCalls = 0;
      let postCalls = 0;
      let restartedBodyCancelled = 0;

      const fetchImpl = (async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCalls += 1;
          return getCalls === 1
            ? initialGetDeferred.promise
            : restartedGetDeferred.promise;
        }
        postCalls += 1;
        if (postCalls === 1) {
          return makeJsonResponse(429, { ok: false });
        }
        return makeJsonResponse(200, {
          ok: true,
          data: {
            status: 'active',
            report: {
              ...ACTIVE_REPORT_ROW,
              reason: 'quoted_higher_price',
              quoted_price_vnd: 20_000_000,
            },
          },
        });
      }) as typeof fetch;

      const initialPrefetch = startBaitReportPrefetch({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        targetSeq: 1,
        hydrateForm: true,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });

      const firstSubmit = await runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: null,
        action: 'report',
        reason: 'quoted_higher_price',
        quotedPriceInput: '20000000',
        note: '',
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });
      assert.ok(firstSubmit.restartedPrefetch);

      // Second submit fires while restarted prefetch is still pending
      const secondSubmit = await runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: null,
        action: 'report',
        reason: 'quoted_higher_price',
        quotedPriceInput: '20000000',
        note: '',
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });

      assert.equal(
        firstSubmit.restartedPrefetch.controller.signal.aborted,
        true
      );
      assert.equal(secondSubmit.restartedPrefetch, null);

      // Late resolution of aborted restarted GET cancels unread body and does NOT clobber state
      restartedGetDeferred.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        body: {
          cancel: async () => {
            restartedBodyCancelled += 1;
          },
        },
        json: async () => ({
          ok: true,
          data: { report: DISMISSED_REPORT_ROW },
        }),
      } as unknown as Response);

      initialGetDeferred.reject(new DOMException('Aborted', 'AbortError'));
      await initialPrefetch.promise;
      await firstSubmit.restartedPrefetch.promise;

      assert.equal(restartedBodyCancelled, 1);
      assert.equal(h.getState().existing?.status, 'active');
      assert.equal(h.getState().existing?.quoted_price_vnd, 20_000_000);
      assert.equal(h.refs.prefetchResolvedRef.current, false);
    }

    // Subcase 2: Target change during restarted prefetch aborts cleanly and prevents stale writes
    {
      const h = makeHarness();
      const initialGetDeferred = createDeferred<Response>();
      const restartedGetDeferred = createDeferred<Response>();
      let getCalls = 0;
      let staleBodyCancelled = 0;

      const fetchImpl = (async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCalls += 1;
          return getCalls === 1
            ? initialGetDeferred.promise
            : restartedGetDeferred.promise;
        }
        return makeJsonResponse(503, { ok: false });
      }) as typeof fetch;

      const initialPrefetch = startBaitReportPrefetch({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        targetSeq: 1,
        hydrateForm: true,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });

      const { restartedPrefetch } = await runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: null,
        action: 'report',
        reason: 'messaged_out_of_stock',
        quotedPriceInput: '',
        note: '',
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });
      assert.ok(restartedPrefetch);

      // Simulate target change cleanup + reset
      h.refs.targetSeqRef.current += 1;
      h.refs.prefetchResolvedRef.current = false;
      h.refs.prefetchAbortRef.current?.abort();
      h.refs.prefetchAbortRef.current = null;

      assert.equal(restartedPrefetch.controller.signal.aborted, true);

      restartedGetDeferred.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        body: {
          cancel: async () => {
            staleBodyCancelled += 1;
          },
        },
        json: async () => ({
          ok: true,
          data: { report: ACTIVE_REPORT_ROW },
        }),
      } as unknown as Response);

      initialGetDeferred.reject(new DOMException('Aborted', 'AbortError'));
      await initialPrefetch.promise;
      await restartedPrefetch.promise;

      assert.equal(staleBodyCancelled, 1);
      assert.equal(h.getState().existing, null);
      assert.equal(h.refs.prefetchResolvedRef.current, false);
    }

    // Subcase 3: Unmount during restarted prefetch aborts cleanly and prevents stale writes
    {
      const h = makeHarness();
      const initialGetDeferred = createDeferred<Response>();
      const restartedGetDeferred = createDeferred<Response>();
      let getCalls = 0;
      let unmountBodyCancelled = 0;

      const fetchImpl = (async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCalls += 1;
          return getCalls === 1
            ? initialGetDeferred.promise
            : restartedGetDeferred.promise;
        }
        return makeJsonResponse(503, { ok: false });
      }) as typeof fetch;

      const initialPrefetch = startBaitReportPrefetch({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        targetSeq: 1,
        hydrateForm: true,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });

      const { restartedPrefetch } = await runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: null,
        action: 'report',
        reason: 'messaged_out_of_stock',
        quotedPriceInput: '',
        note: '',
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });
      assert.ok(restartedPrefetch);

      // Simulate dialog unmount cleanup
      h.refs.mountedRef.current = false;
      h.refs.prefetchAbortRef.current?.abort();
      h.refs.prefetchAbortRef.current = null;

      restartedGetDeferred.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        body: {
          cancel: async () => {
            unmountBodyCancelled += 1;
          },
        },
        json: async () => ({
          ok: true,
          data: { report: ACTIVE_REPORT_ROW },
        }),
      } as unknown as Response);

      initialGetDeferred.reject(new DOMException('Aborted', 'AbortError'));
      await initialPrefetch.promise;
      await restartedPrefetch.promise;

      assert.equal(unmountBodyCancelled, 1);
      assert.equal(h.getCounts().setExistingCalls, 0);
      assert.equal(h.refs.prefetchResolvedRef.current, false);
    }

    // Subcase 4: Target change during in-flight submit does NOT restart prefetch for old target
    {
      const h = makeHarness();
      const postDeferred = createDeferred<Response>();
      let getCalls = 0;

      const fetchImpl = (async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCalls += 1;
          return makeJsonResponse(200, {
            ok: true,
            data: { report: ACTIVE_REPORT_ROW },
          });
        }
        return postDeferred.promise;
      }) as typeof fetch;

      const submitPromise = runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: null,
        action: 'report',
        reason: 'messaged_out_of_stock',
        quotedPriceInput: '',
        note: '',
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        fetchImpl,
      });

      // Switch target while POST is still in flight
      h.refs.targetSeqRef.current += 1;
      h.refs.submitAbortRef.current?.abort();
      h.refs.submitAbortRef.current = null;
      h.refs.submittingRef.current = false;

      postDeferred.resolve(makeJsonResponse(503, { ok: false }));
      const { restartedPrefetch } = await submitPromise;

      assert.equal(restartedPrefetch, null);
      assert.equal(getCalls, 0);
      assert.equal(h.getState().feedback, null);
    }
  });

  it('wires prefetchResolvedRef, restart helpers, cleanup abort, and zero dashes in component source', () => {
    const source = readFileSync(modalPath, 'utf8');
    const testSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');

    for (const token of [
      'prefetchResolvedRef',
      'prefetchResolvedRef.current = false;',
      'shouldRestartBaitReportPrefetch',
      'applyBaitReportPrefetchResult',
      'startBaitReportPrefetch',
      'runBaitReportSubmit',
      'hydrateForm: true',
      'hydrateForm: false',
    ]) {
      assert.ok(
        source.includes(token),
        `BaitPriceReportModal.tsx must include ${token}`
      );
    }

    for (const [label, content] of [
      ['BaitPriceReportModal.tsx', source],
      ['bait-price-report-modal-wave133.test.ts', testSource],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
