import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import {
  pickClientMessages,
  pickClientMessagesDelta,
} from '../../../lib/client-messages';
import ClientMessagesDeltaProvider from '../../providers/ClientMessagesDeltaProvider';
import ApiPlaygroundClient, {
  acceptExecutedPlaygroundResponseState,
  clearPlaygroundAnnouncementPending,
  clearPlaygroundTimer,
  createInitialPlaygroundResponseState,
  createPlaygroundAnnouncementState,
  executePlaygroundRequest,
  formatPlaygroundResponseAnnouncement,
  runControlledPlaygroundRequest,
  sanitizePlaygroundOutcomeType,
  schedulePlaygroundAnnouncement,
  selectPresetPlaygroundResponseState,
  type PlaygroundAcceptedResponseState,
  type PlaygroundAnnouncementState,
} from '../ApiPlaygroundClient';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const CATALOGS = {
  en: enMessages as unknown as Record<string, unknown>,
  vi: viMessages as unknown as Record<string, unknown>,
} as const;

const SAMPLE_PRESETS = [
  {
    id: 'list-products',
    method: 'GET' as const,
    path: '/api/v1/rate/products?limit=3',
  },
];

describe('ApiPlaygroundClient live-region outcome types and re-announcements (DOS/Rate#4798)', () => {
  it('preserves outcomeType across initial, preset, validation_error, network_error, and http_response flows', async () => {
    const initial = createInitialPlaygroundResponseState(
      SAMPLE_PRESETS,
      'GET',
      '/api/v1/rate/products?limit=3'
    );
    assert.equal(initial.outcomeType, null);

    const presetReset = selectPresetPlaygroundResponseState(SAMPLE_PRESETS[0]!);
    assert.equal(presetReset.outcomeType, null);

    // 1. Direct invalid path -> validation_error
    const invalidRes = await executePlaygroundRequest({
      method: 'GET',
      customPath: 'https://evil.example/api/v1/rate/products',
      requestBody: '',
      invalidPathMessage: 'Test path must start with /api/...',
      connectErrorMessage: 'Could not reach the endpoint',
    });
    assert.equal(invalidRes.outcomeType, 'validation_error');
    assert.equal(invalidRes.statusCode, 400);

    // 2. Network rejection -> network_error
    const netRes = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products?limit=3',
      requestBody: '',
      invalidPathMessage: 'Test path must start with /api/...',
      connectErrorMessage: 'Could not reach the endpoint',
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    assert.equal(netRes.outcomeType, 'network_error');
    assert.equal(netRes.statusCode, 500);

    // 3. Real HTTP 400 / 500 / 200 / 204 / oversized responses -> http_response
    for (const status of [200, 400, 500] as const) {
      const httpRes = await executePlaygroundRequest({
        method: 'GET',
        customPath: '/api/v1/rate/products?limit=3',
        requestBody: '',
        invalidPathMessage: 'Test path must start with /api/...',
        connectErrorMessage: 'Could not reach the endpoint',
        now: () => 100,
        fetchImpl: async () =>
          new Response(JSON.stringify({ status }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
      });
      assert.equal(httpRes.outcomeType, 'http_response');
      assert.equal(httpRes.statusCode, status);
    }

    const noContentRes = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products?limit=3',
      requestBody: '',
      invalidPathMessage: 'Test path must start with /api/...',
      connectErrorMessage: 'Could not reach the endpoint',
      now: () => 100,
      fetchImpl: async () => new Response(null, { status: 204 }),
    });
    assert.equal(noContentRes.outcomeType, 'http_response');

    const oversizedRes = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products?limit=3',
      requestBody: '',
      invalidPathMessage: 'Test path must start with /api/...',
      connectErrorMessage: 'Could not reach the endpoint',
      maxResponseBytes: 16,
      now: () => 100,
      fetchImpl: async () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: { 'Content-Length': '999999' },
        }),
    });
    assert.equal(oversizedRes.outcomeType, 'http_response');

    // 4. Controlled runner preserves outcomeType for invalid path, network error, and HTTP response
    const requestSeqRef = { current: 0 };
    const requestAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const seenOutcomes: Array<PlaygroundAcceptedResponseState['outcomeType']> =
      [];

    await runControlledPlaygroundRequest({
      method: 'GET',
      customPath: 'javascript:alert(1)',
      requestBody: '',
      invalidPathMessage: 'Test path must start with /api/...',
      connectErrorMessage: 'Could not reach the endpoint',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      setIsLoading: () => {},
      setAcceptedResponse: (state) => {
        seenOutcomes.push(state.outcomeType);
      },
    });
    await runControlledPlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products?limit=3',
      requestBody: '',
      invalidPathMessage: 'Test path must start with /api/...',
      connectErrorMessage: 'Could not reach the endpoint',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      setIsLoading: () => {},
      setAcceptedResponse: (state) => {
        seenOutcomes.push(state.outcomeType);
      },
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    await runControlledPlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products?limit=3',
      requestBody: '',
      invalidPathMessage: 'Test path must start with /api/...',
      connectErrorMessage: 'Could not reach the endpoint',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      setIsLoading: () => {},
      setAcceptedResponse: (state) => {
        seenOutcomes.push(state.outcomeType);
      },
      fetchImpl: async () =>
        new Response('{"error":"bad request"}', {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    assert.deepEqual(seenOutcomes, [
      'validation_error',
      'network_error',
      'http_response',
    ]);

    // 5. Defensive sanitization of hostile / unknown outcomeType
    assert.equal(
      sanitizePlaygroundOutcomeType('validation_error'),
      'validation_error'
    );
    assert.equal(
      sanitizePlaygroundOutcomeType('network_error'),
      'network_error'
    );
    assert.equal(
      sanitizePlaygroundOutcomeType('http_response'),
      'http_response'
    );
    assert.equal(sanitizePlaygroundOutcomeType('__proto__'), null);
    assert.equal(sanitizePlaygroundOutcomeType(123), null);

    const acceptedFallback = acceptExecutedPlaygroundResponseState(
      SAMPLE_PRESETS,
      'GET',
      '/api/v1/rate/products?limit=3',
      { statusCode: 200, latencyMs: 12, responseJson: '{}' }
    );
    assert.equal(acceptedFallback.outcomeType, 'http_response');
  });

  it('announces localized validation and network errors directly without synthetic HTTP 400/500 statuses', () => {
    for (const locale of ['en', 'vi'] as const) {
      const devMsgs = CATALOGS[locale].developers as Record<string, string>;

      // Client-side invalid path: announces localized pgErrPathPrefix directly, never HTTP 400
      const validationAnnouncement = formatPlaygroundResponseAnnouncement({
        statusCode: 400,
        latencyMs: null,
        locale,
        responseTitle: devMsgs.pgResponsePayloadTitle!,
        outcomeType: 'validation_error',
        invalidPathMessage: devMsgs.pgErrPathPrefix!,
        connectErrorMessage: devMsgs.pgErrConnect!,
      });
      assert.equal(validationAnnouncement, devMsgs.pgErrPathPrefix);
      assert.equal(validationAnnouncement.includes('HTTP 400'), false);

      // Client-side network failure: announces localized pgErrConnect directly, never HTTP 500
      const networkAnnouncement = formatPlaygroundResponseAnnouncement({
        statusCode: 500,
        latencyMs: null,
        locale,
        responseTitle: devMsgs.pgResponsePayloadTitle!,
        outcomeType: 'network_error',
        invalidPathMessage: devMsgs.pgErrPathPrefix!,
        connectErrorMessage: devMsgs.pgErrConnect!,
      });
      assert.equal(networkAnnouncement, devMsgs.pgErrConnect);
      assert.equal(networkAnnouncement.includes('HTTP 500'), false);

      // Real endpoint HTTP 400 and HTTP 500 responses still announce their HTTP status
      const realHttp400 = formatPlaygroundResponseAnnouncement({
        statusCode: 400,
        latencyMs: 18,
        locale,
        responseTitle: devMsgs.pgResponsePayloadTitle!,
        outcomeType: 'http_response',
        invalidPathMessage: devMsgs.pgErrPathPrefix!,
        connectErrorMessage: devMsgs.pgErrConnect!,
      });
      assert.equal(
        realHttp400,
        `${devMsgs.pgResponsePayloadTitle}: HTTP 400 (18 ms)`
      );

      const realHttp500 = formatPlaygroundResponseAnnouncement({
        statusCode: 500,
        latencyMs: 25,
        locale,
        responseTitle: devMsgs.pgResponsePayloadTitle!,
        outcomeType: 'http_response',
        invalidPathMessage: devMsgs.pgErrPathPrefix!,
        connectErrorMessage: devMsgs.pgErrConnect!,
      });
      assert.equal(
        realHttp500,
        `${devMsgs.pgResponsePayloadTitle}: HTTP 500 (25 ms)`
      );
    }

    // Missing localized error copy on local error returns empty string rather than synthetic HTTP status
    assert.equal(
      formatPlaygroundResponseAnnouncement({
        statusCode: 400,
        latencyMs: null,
        locale: 'en',
        responseTitle: 'JSON response',
        outcomeType: 'validation_error',
      }),
      ''
    );
    assert.equal(
      formatPlaygroundResponseAnnouncement({
        statusCode: 500,
        latencyMs: null,
        locale: 'en',
        responseTitle: 'JSON response',
        outcomeType: 'network_error',
      }),
      ''
    );
  });

  it('re-announces repeated identical actions within the reset delay via separate committed updates and cleans up timers/rAF', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
      current: null,
    };
    const stateRef: { current: PlaygroundAnnouncementState } = {
      current: createPlaygroundAnnouncementState(),
    };
    const mountedRef = { current: true };
    const announcements: string[] = [];

    // 1. Copy snippet twice within 2,000ms using default Node setTimeout(0) fallback
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Code: Copied',
      2_000,
      mountedRef,
      { stateRef }
    );
    assert.deepEqual(announcements, ['Code: Copied']);

    t.mock.timers.tick(500);
    // Second identical copy before 2,000ms elapsed clears synchronously
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Code: Copied',
      2_000,
      mountedRef,
      { stateRef }
    );
    assert.deepEqual(announcements, ['Code: Copied', '']);
    assert.notEqual(stateRef.current.pendingRepopulate, null);

    // Next tick commits the repopulated announcement in a separate update
    t.mock.timers.tick(0);
    assert.deepEqual(announcements, ['Code: Copied', '', 'Code: Copied']);
    assert.equal(stateRef.current.pendingRepopulate, null);
    assert.notEqual(timerRef.current, null);

    // Old 2,000ms timer (at t=2,000) was cancelled; 1,500ms later it must still be active
    t.mock.timers.tick(1_500);
    assert.deepEqual(announcements, ['Code: Copied', '', 'Code: Copied']);

    // Full 2,000ms from re-announcement clears the live region back to empty
    t.mock.timers.tick(500);
    assert.deepEqual(announcements, ['Code: Copied', '', 'Code: Copied', '']);
    assert.equal(timerRef.current, null);

    // 2. Submitting the same invalid path twice within 4,000ms clears and repopulates
    announcements.length = 0;
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Test path must start with /api/...',
      4_000,
      mountedRef,
      { stateRef }
    );
    assert.deepEqual(announcements, ['Test path must start with /api/...']);

    t.mock.timers.tick(1_000);
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Test path must start with /api/...',
      4_000,
      mountedRef,
      { stateRef }
    );
    assert.deepEqual(announcements, ['Test path must start with /api/...', '']);

    // Triple rapid submit before tick fires cancels intermediate pending handle
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Test path must start with /api/...',
      4_000,
      mountedRef,
      { stateRef }
    );
    t.mock.timers.tick(0);
    assert.deepEqual(announcements, [
      'Test path must start with /api/...',
      '',
      '',
      'Test path must start with /api/...',
    ]);

    // 3. Switching to a different message updates directly without waiting for reset
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Copied JSON',
      2_000,
      mountedRef,
      { stateRef }
    );
    assert.equal(announcements[announcements.length - 1], 'Copied JSON');

    // 4. Preset / popstate / unmount cleanup cancels pending repopulate and ignores late callbacks
    const pendingCallbacks: Array<() => void> = [];
    let canceledCount = 0;
    announcements.length = 0;
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Copied JSON',
      2_000,
      mountedRef,
      {
        stateRef,
        scheduleNextFrame: (cb) => {
          pendingCallbacks.push(cb);
          return {
            cancel: () => {
              canceledCount += 1;
            },
          };
        },
      }
    );
    assert.deepEqual(announcements, ['']);
    assert.equal(pendingCallbacks.length, 1);

    // Preset switch / popstate clears timer and pending frame
    clearPlaygroundTimer(timerRef);
    clearPlaygroundAnnouncementPending(stateRef);
    assert.equal(canceledCount, 1);
    assert.equal(stateRef.current.pendingRepopulate, null);

    // Even if a stale frame callback fires late, generation guard blocks it
    pendingCallbacks[0]!();
    assert.deepEqual(announcements, ['']);
    assert.equal(timerRef.current, null);

    // 4b. Stale frame callback firing late while a newer pending handle is active
    // must NOT clobber the newer handle (no rAF/timer leak)
    const lateCallbacks: Array<() => void> = [];
    const canceledTokens: string[] = [];
    announcements.length = 0;
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Copied JSON',
      2_000,
      mountedRef,
      { stateRef }
    );
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Copied JSON',
      2_000,
      mountedRef,
      {
        stateRef,
        scheduleNextFrame: (cb) => {
          lateCallbacks.push(cb);
          return { cancel: () => canceledTokens.push('handle1') };
        },
      }
    );
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Copied JSON',
      2_000,
      mountedRef,
      {
        stateRef,
        scheduleNextFrame: (cb) => {
          lateCallbacks.push(cb);
          return { cancel: () => canceledTokens.push('handle2') };
        },
      }
    );
    // Fire stale handle1 callback late: handle2 must remain registered and cancelable
    lateCallbacks[0]!();
    assert.notEqual(stateRef.current.pendingRepopulate, null);
    clearPlaygroundAnnouncementPending(stateRef);
    assert.deepEqual(canceledTokens, ['handle1', 'handle2']);
    assert.equal(stateRef.current.pendingRepopulate, null);

    // 5. Unmount guard blocks pending repopulate even if not explicitly cleared
    pendingCallbacks.length = 0;
    announcements.length = 0;
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Copied JSON',
      2_000,
      mountedRef,
      { stateRef }
    );
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => announcements.push(msg),
      'Copied JSON',
      2_000,
      mountedRef,
      {
        stateRef,
        scheduleNextFrame: (cb) => {
          pendingCallbacks.push(cb);
          return { cancel: () => {} };
        },
      }
    );
    mountedRef.current = false;
    pendingCallbacks[0]!();
    assert.deepEqual(announcements, ['Copied JSON', '']);
    assert.equal(timerRef.current, null);
  });

  it('uses double-rAF with full cancelAnimationFrame cleanup when browser animation frames exist', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    const g = globalThis as unknown as {
      requestAnimationFrame?: (cb: FrameRequestCallback) => number;
      cancelAnimationFrame?: (id: number) => void;
    };
    const origRaf = g.requestAnimationFrame;
    const origCancelRaf = g.cancelAnimationFrame;

    let nextId = 1;
    const frames = new Map<number, FrameRequestCallback>();
    const canceledIds: number[] = [];

    g.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    };
    g.cancelAnimationFrame = (id: number) => {
      canceledIds.push(id);
      frames.delete(id);
    };

    try {
      const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
        current: null,
      };
      const stateRef: { current: PlaygroundAnnouncementState } = {
        current: createPlaygroundAnnouncementState(),
      };
      const mountedRef = { current: true };
      const announcements: string[] = [];

      schedulePlaygroundAnnouncement(
        timerRef,
        (msg) => announcements.push(msg),
        'Code: Copied',
        2_000,
        mountedRef,
        { stateRef }
      );
      schedulePlaygroundAnnouncement(
        timerRef,
        (msg) => announcements.push(msg),
        'Code: Copied',
        2_000,
        mountedRef,
        { stateRef }
      );
      assert.deepEqual(announcements, ['Code: Copied', '']);
      assert.equal(frames.size, 1);

      // Flush frame 1 -> queues frame 2, has NOT repopulated yet so frame 1 paints empty
      const [firstId, firstCb] = [...frames.entries()][0]!;
      frames.delete(firstId);
      firstCb(16);
      assert.deepEqual(announcements, ['Code: Copied', '']);
      assert.equal(frames.size, 1);

      // Flush frame 2 -> repopulates in a separate painted frame
      const [secondId, secondCb] = [...frames.entries()][0]!;
      frames.delete(secondId);
      secondCb(32);
      assert.deepEqual(announcements, ['Code: Copied', '', 'Code: Copied']);
      assert.equal(frames.size, 0);

      // Trigger another identical action and cancel mid-flight between frame 1 and frame 2
      schedulePlaygroundAnnouncement(
        timerRef,
        (msg) => announcements.push(msg),
        'Code: Copied',
        2_000,
        mountedRef,
        { stateRef }
      );
      const [thirdId, thirdCb] = [...frames.entries()][0]!;
      frames.delete(thirdId);
      thirdCb(48);
      assert.equal(frames.size, 1);
      const [fourthId] = [...frames.entries()][0]!;

      clearPlaygroundTimer(timerRef);
      clearPlaygroundAnnouncementPending(stateRef);
      assert.deepEqual(canceledIds, [fourthId]);
      assert.equal(frames.size, 0);
    } finally {
      if (origRaf === undefined) {
        delete g.requestAnimationFrame;
      } else {
        g.requestAnimationFrame = origRaf;
      }
      if (origCancelRaf === undefined) {
        delete g.cancelAnimationFrame;
      } else {
        g.cancelAnimationFrame = origCancelRaf;
      }
    }
  });

  it('wires cleanup across unmount/popstate/preset and renders cleanly with slimmed developers client delta', () => {
    for (const locale of ['en', 'vi'] as const) {
      const catalog = CATALOGS[locale];
      const shared = pickClientMessages(catalog, 'shared');
      const delta = pickClientMessagesDelta(catalog, 'developers');
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: shared, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: delta },
            React.createElement(ApiPlaygroundClient)
          )
        )
      );
      assert.ok(html.includes('data-testid="api-playground-status"'));
      assert.doesNotMatch(html, /[\u2013\u2014]|&[mn]dash;/i);
    }

    const src = readFileSync(
      join(webSrcDir, 'components/developers/ApiPlaygroundClient.tsx'),
      'utf8'
    );
    const pendingClears = [
      ...src.matchAll(
        /(?<!function\s)clearPlaygroundAnnouncementPending\(liveAnnouncementStateRef\)/g
      ),
    ];
    assert.equal(
      pendingClears.length,
      4,
      'ApiPlaygroundClient must clear pending repopulate state on unmount, popstate (parsed + fallback), and preset selection'
    );
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
    assert.doesNotMatch(
      readFileSync(fileURLToPath(import.meta.url), 'utf8'),
      /[\u2013\u2014]|&[mn]dash;/i
    );
  });
});
