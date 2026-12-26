import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  executeAdminModerationQueueFetch,
  executeAdminModerationSingleMutation,
  parseAdminModerationQueueResponse,
  type AdminModerationNotice,
  type AdminModerationResponseLike,
  type AdminPlacePhoto,
  type ModerationQueueScope,
} from '../PlaceModerationConsole';

const testDir = dirname(fileURLToPath(import.meta.url));
const consolePath = join(testDir, '..', 'PlaceModerationConsole.tsx');

const MESSAGES = {
  unauthorizedError: 'Invalid or unauthorized moderation secret (401).',
  notConfiguredError:
    'Moderation secret is not configured on the server (503).',
  genericError: 'Could not complete the request. Please try again.',
} as const;

function makeMockResponse(options: {
  ok?: boolean;
  status?: number;
  jsonValue?: unknown;
}) {
  const status = options.status ?? 200;
  const headers = new Headers({ 'content-type': 'application/json' });
  const response: AdminModerationResponseLike = {
    ok: options.ok ?? (status >= 200 && status < 300),
    status,
    headers,
    body: {
      cancel: () => Promise.resolve(),
    },
    json: async () => options.jsonValue,
  };
  return response;
}

function makeQueueRefs() {
  return {
    mountedRef: { current: true },
    sessionGenerationRef: { current: 1 },
    fetchSeqRef: {
      current: {
        photos: 0,
        claims: 0,
        businesses: 0,
        listings: 0,
      } as Record<ModerationQueueScope, number>,
    },
    fetchAbortRef: {
      current: {
        photos: null,
        claims: null,
        businesses: null,
        listings: null,
      } as Record<ModerationQueueScope, AbortController | null>,
    },
  };
}

describe('PlaceModerationConsole Wave 139 post-mutation success notice preservation', () => {
  test('executeAdminModerationQueueFetch suppresses error statusNotice when suppressErrorNotice is true while keeping per-scope queue error state', async () => {
    const refs = makeQueueRefs();
    const loadingStates: boolean[] = [];
    const queueErrors: Array<{ hasError: boolean; message: string | null }> =
      [];
    const notices: AdminModerationNotice[] = [];
    const lockedMessages: Array<string | null> = [];

    // 1. Server 500 queue_error path
    const serverErrorOutcome =
      await executeAdminModerationQueueFetch<AdminPlacePhoto>({
        scope: 'photos',
        url: '/api/v1/rate/admin/place-photos?filter=pending&limit=50',
        secret: 'sec-1',
        messages: MESSAGES,
        suppressErrorNotice: true,
        parseResponse: (res, signal) =>
          parseAdminModerationQueueResponse<AdminPlacePhoto>(
            res,
            'photos',
            MESSAGES,
            signal
          ),
        refs,
        callbacks: {
          setLoading: (v) => loadingStates.push(v),
          setQueueError: (hasError, message) =>
            queueErrors.push({ hasError, message }),
          setItems: () => {},
          pruneSelection: () => {},
          setStatusNotice: (n) => notices.push(n),
          lockWithError: (m) => lockedMessages.push(m),
        },
        fetchImpl: (async () =>
          makeMockResponse({
            ok: false,
            status: 500,
            jsonValue: { ok: false, error: 'Database timeout' },
          })) as unknown as typeof fetch,
      });

    assert.equal(serverErrorOutcome, 'queue_error');
    assert.deepEqual(notices, []);
    assert.deepEqual(lockedMessages, []);
    assert.deepEqual(queueErrors, [
      { hasError: false, message: null },
      { hasError: true, message: 'Database timeout' },
    ]);
    assert.deepEqual(loadingStates, [true, false]);

    // 2. Non-abort network rejection path
    const networkLoadingStates: boolean[] = [];
    const networkQueueErrors: Array<{
      hasError: boolean;
      message: string | null;
    }> = [];
    const networkNotices: AdminModerationNotice[] = [];
    const networkLockedMessages: Array<string | null> = [];

    const networkErrorOutcome =
      await executeAdminModerationQueueFetch<AdminPlacePhoto>({
        scope: 'photos',
        url: '/api/v1/rate/admin/place-photos?filter=pending&limit=50',
        secret: 'sec-1',
        messages: MESSAGES,
        suppressErrorNotice: true,
        parseResponse: (res, signal) =>
          parseAdminModerationQueueResponse<AdminPlacePhoto>(
            res,
            'photos',
            MESSAGES,
            signal
          ),
        refs,
        callbacks: {
          setLoading: (v) => networkLoadingStates.push(v),
          setQueueError: (hasError, message) =>
            networkQueueErrors.push({ hasError, message }),
          setItems: () => {},
          pruneSelection: () => {},
          setStatusNotice: (n) => networkNotices.push(n),
          lockWithError: (m) => networkLockedMessages.push(m),
        },
        fetchImpl: (async () => {
          throw new TypeError('Failed to fetch');
        }) as unknown as typeof fetch,
      });

    assert.equal(networkErrorOutcome, 'queue_error');
    assert.deepEqual(networkNotices, []);
    assert.deepEqual(networkLockedMessages, []);
    assert.deepEqual(networkQueueErrors, [
      { hasError: false, message: null },
      { hasError: true, message: MESSAGES.genericError },
    ]);
    assert.deepEqual(networkLoadingStates, [true, false]);
  });

  test('executeAdminModerationQueueFetch still locks immediately on auth_locked even when suppressErrorNotice is true', async () => {
    const refs = makeQueueRefs();
    const notices: AdminModerationNotice[] = [];
    const lockedMessages: Array<string | null> = [];
    const queueErrors: Array<{ hasError: boolean; message: string | null }> =
      [];

    const outcome = await executeAdminModerationQueueFetch<AdminPlacePhoto>({
      scope: 'photos',
      url: '/api/v1/rate/admin/place-photos?filter=pending&limit=50',
      secret: 'expired-secret',
      messages: MESSAGES,
      suppressErrorNotice: true,
      parseResponse: (res, signal) =>
        parseAdminModerationQueueResponse<AdminPlacePhoto>(
          res,
          'photos',
          MESSAGES,
          signal
        ),
      refs,
      callbacks: {
        setLoading: () => {},
        setQueueError: (hasError, message) =>
          queueErrors.push({ hasError, message }),
        setItems: () => {},
        pruneSelection: () => {},
        setStatusNotice: (n) => notices.push(n),
        lockWithError: (m) => lockedMessages.push(m),
      },
      fetchImpl: (async () =>
        makeMockResponse({
          ok: false,
          status: 401,
          jsonValue: { ok: false, error: 'Unauthorized' },
        })) as unknown as typeof fetch,
    });

    assert.equal(outcome, 'auth_locked');
    assert.deepEqual(lockedMessages, [MESSAGES.unauthorizedError]);
    assert.deepEqual(notices, []);
    assert.deepEqual(queueErrors, [{ hasError: false, message: null }]);
  });

  test('executeAdminModerationQueueFetch preserves default error statusNotice behavior when suppressErrorNotice is omitted or false', async () => {
    for (const flag of [undefined, false] as const) {
      const refs = makeQueueRefs();
      const notices: AdminModerationNotice[] = [];
      const queueErrors: Array<{ hasError: boolean; message: string | null }> =
        [];

      const serverOutcome =
        await executeAdminModerationQueueFetch<AdminPlacePhoto>({
          scope: 'photos',
          url: '/api/v1/rate/admin/place-photos?filter=pending&limit=50',
          secret: 'sec-1',
          messages: MESSAGES,
          ...(flag === undefined ? {} : { suppressErrorNotice: flag }),
          parseResponse: (res, signal) =>
            parseAdminModerationQueueResponse<AdminPlacePhoto>(
              res,
              'photos',
              MESSAGES,
              signal
            ),
          refs,
          callbacks: {
            setLoading: () => {},
            setQueueError: (hasError, message) =>
              queueErrors.push({ hasError, message }),
            setItems: () => {},
            pruneSelection: () => {},
            setStatusNotice: (n) => notices.push(n),
            lockWithError: () => {},
          },
          fetchImpl: (async () =>
            makeMockResponse({
              ok: false,
              status: 500,
              jsonValue: { ok: false, error: 'Queue fetch failed' },
            })) as unknown as typeof fetch,
        });

      assert.equal(serverOutcome, 'queue_error');
      assert.deepEqual(notices, [
        { kind: 'error', message: 'Queue fetch failed' },
      ]);
      assert.deepEqual(queueErrors.at(-1), {
        hasError: true,
        message: 'Queue fetch failed',
      });

      notices.length = 0;
      queueErrors.length = 0;

      const networkOutcome =
        await executeAdminModerationQueueFetch<AdminPlacePhoto>({
          scope: 'photos',
          url: '/api/v1/rate/admin/place-photos?filter=pending&limit=50',
          secret: 'sec-1',
          messages: MESSAGES,
          ...(flag === undefined ? {} : { suppressErrorNotice: flag }),
          parseResponse: (res, signal) =>
            parseAdminModerationQueueResponse<AdminPlacePhoto>(
              res,
              'photos',
              MESSAGES,
              signal
            ),
          refs,
          callbacks: {
            setLoading: () => {},
            setQueueError: (hasError, message) =>
              queueErrors.push({ hasError, message }),
            setItems: () => {},
            pruneSelection: () => {},
            setStatusNotice: (n) => notices.push(n),
            lockWithError: () => {},
          },
          fetchImpl: (async () => {
            throw new TypeError('Offline');
          }) as unknown as typeof fetch,
        });

      assert.equal(networkOutcome, 'queue_error');
      assert.deepEqual(notices, [
        { kind: 'error', message: MESSAGES.genericError },
      ]);
      assert.deepEqual(queueErrors.at(-1), {
        hasError: true,
        message: MESSAGES.genericError,
      });
    }
  });

  test('executeAdminModerationSingleMutation preserves success notice and returns ok when post-mutation queue refresh fails or throws unexpectedly', async () => {
    // 1. Composed flow: mutation succeeds, post-mutation queue refresh gets 500 with suppressErrorNotice: true
    let currentNotice: AdminModerationNotice | null = null;
    const queueErrors: Array<{ hasError: boolean; message: string | null }> =
      [];
    const queueRefs = makeQueueRefs();
    const mutationRefs = {
      mountedRef: { current: true },
      sessionGenerationRef: { current: 1 },
      busyRef: { current: false },
      batchRunningRef: { current: false },
    };
    const busyEvents: Array<string | null> = [];

    const composedOutcome = await executeAdminModerationSingleMutation({
      itemId: 'photo-1',
      activeSecret: 'sec-1',
      batchRunning: false,
      messages: MESSAGES,
      refs: mutationRefs,
      callbacks: {
        setBusyId: (id) => busyEvents.push(id),
        setStatusNotice: (n) => {
          currentNotice = n;
        },
        lockWithError: () => {},
        executeRequest: async () => ({ ok: true }),
        onSuccess: () => {
          currentNotice = { kind: 'success', message: 'Photo approved.' };
        },
        refreshQueue: async () => {
          await executeAdminModerationQueueFetch<AdminPlacePhoto>({
            scope: 'photos',
            url: '/api/v1/rate/admin/place-photos?filter=pending&limit=50',
            secret: 'sec-1',
            messages: MESSAGES,
            suppressErrorNotice: true,
            parseResponse: (res, signal) =>
              parseAdminModerationQueueResponse<AdminPlacePhoto>(
                res,
                'photos',
                MESSAGES,
                signal
              ),
            refs: queueRefs,
            callbacks: {
              setLoading: () => {},
              setQueueError: (hasError, message) =>
                queueErrors.push({ hasError, message }),
              setItems: () => {},
              pruneSelection: () => {},
              setStatusNotice: (n) => {
                currentNotice = n;
              },
              lockWithError: () => {},
            },
            fetchImpl: (async () =>
              makeMockResponse({
                ok: false,
                status: 500,
                jsonValue: { ok: false, error: 'Transient 500 on refresh' },
              })) as unknown as typeof fetch,
          });
        },
      },
    });

    assert.equal(composedOutcome, 'ok');
    assert.deepEqual(currentNotice, {
      kind: 'success',
      message: 'Photo approved.',
    });
    assert.deepEqual(queueErrors.at(-1), {
      hasError: true,
      message: 'Transient 500 on refresh',
    });
    assert.equal(mutationRefs.busyRef.current, false);
    assert.deepEqual(busyEvents, ['photo-1', null]);

    // 2. Unexpected async rejection from callbacks.refreshQueue()
    currentNotice = null;
    busyEvents.length = 0;

    const asyncRejectOutcome = await executeAdminModerationSingleMutation({
      itemId: 'photo-2',
      activeSecret: 'sec-1',
      batchRunning: false,
      messages: MESSAGES,
      refs: mutationRefs,
      callbacks: {
        setBusyId: (id) => busyEvents.push(id),
        setStatusNotice: (n) => {
          currentNotice = n;
        },
        lockWithError: () => {},
        executeRequest: async () => ({ ok: true }),
        onSuccess: () => {
          currentNotice = { kind: 'success', message: 'Photo deleted.' };
        },
        refreshQueue: async () => {
          throw new Error('Unexpected refresh crash');
        },
      },
    });

    assert.equal(asyncRejectOutcome, 'ok');
    assert.deepEqual(currentNotice, {
      kind: 'success',
      message: 'Photo deleted.',
    });
    assert.equal(mutationRefs.busyRef.current, false);
    assert.deepEqual(busyEvents, ['photo-2', null]);

    // 3. Unexpected synchronous throw from callbacks.refreshQueue()
    currentNotice = null;
    busyEvents.length = 0;

    const syncThrowOutcome = await executeAdminModerationSingleMutation({
      itemId: 'photo-3',
      activeSecret: 'sec-1',
      batchRunning: false,
      messages: MESSAGES,
      refs: mutationRefs,
      callbacks: {
        setBusyId: (id) => busyEvents.push(id),
        setStatusNotice: (n) => {
          currentNotice = n;
        },
        lockWithError: () => {},
        executeRequest: async () => ({ ok: true }),
        onSuccess: () => {
          currentNotice = { kind: 'success', message: 'Claim revoked.' };
        },
        refreshQueue: () => {
          throw new Error('Synchronous refresh crash');
        },
      },
    });

    assert.equal(syncThrowOutcome, 'ok');
    assert.deepEqual(currentNotice, {
      kind: 'success',
      message: 'Claim revoked.',
    });
    assert.equal(mutationRefs.busyRef.current, false);
    assert.deepEqual(busyEvents, ['photo-3', null]);
  });

  test('executeAdminModerationSingleMutation still reports error when executeRequest itself throws and locks on post-mutation auth_locked refresh', async () => {
    // 1. Pre-success executeRequest throw still sets genericError and returns error
    let currentNotice: AdminModerationNotice | null = null;
    let onSuccessCalls = 0;
    let refreshCalls = 0;
    const mutationRefs = {
      mountedRef: { current: true },
      sessionGenerationRef: { current: 1 },
      busyRef: { current: false },
      batchRunningRef: { current: false },
    };

    const reqThrowOutcome = await executeAdminModerationSingleMutation({
      itemId: 'claim-1',
      activeSecret: 'sec-1',
      batchRunning: false,
      messages: MESSAGES,
      refs: mutationRefs,
      callbacks: {
        setBusyId: () => {},
        setStatusNotice: (n) => {
          currentNotice = n;
        },
        lockWithError: () => {},
        executeRequest: async () => {
          throw new Error('Network failure during PATCH');
        },
        onSuccess: () => {
          onSuccessCalls += 1;
        },
        refreshQueue: async () => {
          refreshCalls += 1;
        },
      },
    });

    assert.equal(reqThrowOutcome, 'error');
    assert.deepEqual(currentNotice, {
      kind: 'error',
      message: MESSAGES.genericError,
    });
    assert.equal(onSuccessCalls, 0);
    assert.equal(refreshCalls, 0);
    assert.equal(mutationRefs.busyRef.current, false);

    // 2. Post-mutation refresh hitting 401 still locks console immediately
    const lockedMessages: Array<string | null> = [];
    const queueRefs = makeQueueRefs();
    const authOutcome = await executeAdminModerationSingleMutation({
      itemId: 'claim-2',
      activeSecret: 'sec-1',
      batchRunning: false,
      messages: MESSAGES,
      refs: mutationRefs,
      callbacks: {
        setBusyId: () => {},
        setStatusNotice: (n) => {
          currentNotice = n;
        },
        lockWithError: (m) => lockedMessages.push(m),
        executeRequest: async () => ({ ok: true }),
        onSuccess: () => {
          currentNotice = { kind: 'success', message: 'Claim verified.' };
        },
        refreshQueue: async () => {
          await executeAdminModerationQueueFetch<AdminPlacePhoto>({
            scope: 'claims',
            url: '/api/v1/rate/admin/place-claims?status=pending&limit=50',
            secret: 'sec-1',
            messages: MESSAGES,
            suppressErrorNotice: true,
            parseResponse: (res, signal) =>
              parseAdminModerationQueueResponse<AdminPlacePhoto>(
                res,
                'claims',
                MESSAGES,
                signal
              ),
            refs: queueRefs,
            callbacks: {
              setLoading: () => {},
              setQueueError: () => {},
              setItems: () => {},
              pruneSelection: () => {},
              setStatusNotice: (n) => {
                currentNotice = n;
              },
              lockWithError: (m) => {
                mutationRefs.sessionGenerationRef.current += 1;
                lockedMessages.push(m);
              },
            },
            fetchImpl: (async () =>
              makeMockResponse({
                ok: false,
                status: 401,
                jsonValue: { ok: false, error: 'Unauthorized' },
              })) as unknown as typeof fetch,
          });
        },
      },
    });

    assert.equal(authOutcome, 'ok');
    assert.deepEqual(lockedMessages, [MESSAGES.unauthorizedError]);
  });

  test('PlaceModerationConsole.tsx wires suppressErrorNotice across all four fetch*Queue helpers and all post-mutation refresh sites only', () => {
    const src = readFileSync(consolePath, 'utf8');

    // Zero Unicode em/en-dashes
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);

    // Every fetch*Queue helper forwards options?.suppressErrorNotice
    const forwardedMatches = [
      ...src.matchAll(/suppressErrorNotice:\s*options\?\.suppressErrorNotice/g),
    ];
    assert.equal(
      forwardedMatches.length,
      4,
      `expected 4 fetch*Queue helpers forwarding options?.suppressErrorNotice, found ${forwardedMatches.length}`
    );

    // Exactly 8 post-mutation refresh sites pass { suppressErrorNotice: true }
    // (4 single-mutation handlers + 4 scopes in handleConfirmBatch)
    const suppressedCallMatches = [
      ...src.matchAll(/suppressErrorNotice:\s*true/g),
    ];
    assert.equal(
      suppressedCallMatches.length,
      8,
      `expected 8 post-mutation refresh sites with suppressErrorNotice: true, found ${suppressedCallMatches.length}`
    );

    // Interactive unlock, filter changes, and manual refresh keep default (false)
    const unlockBlock = src.slice(
      src.indexOf('const unlockWithSecret ='),
      src.indexOf('const handleUnlockSubmit =')
    );
    assert.doesNotMatch(unlockBlock, /suppressErrorNotice/);

    const filterAndRefreshBlock = src.slice(
      src.indexOf('const handleSelectPhotoFilter ='),
      src.indexOf('const executeBusinessModerationRequest =')
    );
    assert.doesNotMatch(filterAndRefreshBlock, /suppressErrorNotice/);
  });
});
