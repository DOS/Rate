import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { extractAssistantPageContext } from '../assistant-context';
import {
  ASSISTANT_MESSAGE_FETCH_TIMEOUT_MS,
  ASSISTANT_PRODUCT_FETCH_TIMEOUT_MS,
  ASSISTANT_SESSION_FETCH_TIMEOUT_MS,
  ASSISTANT_SSE_IDLE_TIMEOUT_MS,
  MAX_ASSISTANT_MESSAGE_JSON_RESPONSE_BYTES,
  abortAssistantStreamAndInterrupt,
  readBoundedAssistantJsonResponse,
  readSafeAssistantResponseMeta,
  restoreAssistantSessionHistory,
  sendAssistantChatMessage,
  toggleAssistantCitedWatchlistItem,
  type AssistantChatMessage,
  type AssistantCitedCatalogItem,
  type AssistantNoticeKind,
} from '../AssistantSidebar';
import {
  getWatchlist,
  removeWatchlistItem,
} from '../../watchlist/watchlist-store';

const testDir = dirname(fileURLToPath(import.meta.url));
const assistantDir = join(testDir, '..');

function makeCancelTrackedStream(
  chunks: Uint8Array[],
  opts?: {
    hangAfterChunks?: boolean;
    hangingCancel?: boolean;
    rejectingCancel?: boolean;
    throwingReleaseLock?: boolean;
  }
): {
  stream: {
    getReader: () => ReadableStreamDefaultReader<Uint8Array>;
    cancel: () => Promise<void>;
  };
  getReaderCancelCount: () => number;
  getBodyCancelCount: () => number;
  getReleaseLockCount: () => number;
} {
  let readerCancelCount = 0;
  let bodyCancelCount = 0;
  let releaseLockCount = 0;
  let index = 0;

  const reader = {
    read: () => {
      if (index < chunks.length) {
        const value = chunks[index]!;
        index += 1;
        return Promise.resolve({ done: false as const, value });
      }
      if (opts?.hangAfterChunks) {
        return new Promise<ReadableStreamReadResult<Uint8Array>>(() => {});
      }
      return Promise.resolve({ done: true as const, value: undefined });
    },
    cancel: () => {
      readerCancelCount += 1;
      if (opts?.hangingCancel) {
        return new Promise<void>(() => {});
      }
      if (opts?.rejectingCancel) {
        return Promise.reject(new Error('cancel failed'));
      }
      return Promise.resolve();
    },
    releaseLock: () => {
      releaseLockCount += 1;
      if (opts?.throwingReleaseLock) {
        throw new Error('releaseLock failed');
      }
    },
    closed: Promise.resolve(undefined),
  } as unknown as ReadableStreamDefaultReader<Uint8Array>;

  return {
    stream: {
      getReader: () => reader,
      cancel: () => {
        bodyCancelCount += 1;
        return Promise.resolve();
      },
    },
    getReaderCancelCount: () => readerCancelCount,
    getBodyCancelCount: () => bodyCancelCount,
    getReleaseLockCount: () => releaseLockCount,
  };
}

function makeMockResponse(init: {
  ok: boolean;
  status: number;
  headers?: Record<string, string> | Headers;
  body?: unknown;
  text?: () => Promise<unknown>;
  json?: () => Promise<unknown>;
  type?: string;
  redirected?: boolean;
}): {
  response: Response;
  getBodyCancelCount: () => number;
} {
  let bodyCancelCount = 0;
  const resolvedBody =
    init.body !== undefined
      ? init.body
      : {
          cancel: () => {
            bodyCancelCount += 1;
            return Promise.resolve();
          },
        };
  const resolvedHeaders =
    init.headers instanceof Headers ||
    (init.headers !== undefined &&
      init.headers !== null &&
      typeof (init.headers as { get?: unknown }).get === 'function')
      ? init.headers
      : new Headers(init.headers ?? {});

  const resp = {
    ok: init.ok,
    status: init.status,
    type: init.type ?? 'basic',
    redirected: init.redirected ?? false,
    headers: resolvedHeaders,
    body: resolvedBody,
    ...(init.text ? { text: init.text } : {}),
    ...(init.json ? { json: init.json } : {}),
  } as unknown as Response;

  return {
    response: resp,
    getBodyCancelCount: () => bodyCancelCount,
  };
}

function createChatHarness(initial?: {
  sessionId?: string | null;
  tier?: 'guest' | 'user' | null;
  messages?: AssistantChatMessage[];
  draft?: string;
  mounted?: boolean;
}) {
  let mounted = initial?.mounted ?? true;
  const state = {
    messages: initial?.messages ? [...initial.messages] : [],
    draft: initial?.draft ?? '',
    streaming: false,
    notice: null as AssistantNoticeKind | null,
    persistedSessionId: initial?.sessionId ?? null,
    callerTier: (initial?.tier ?? null) as 'guest' | 'user' | null,
    postUnmountWrites: 0,
    abortRef: { current: null as AbortController | null },
    sessionIdRef: { current: initial?.sessionId ?? null },
    activeRunIdRef: { current: null as string | null },
    callerTierRef: { current: initial?.tier ?? null },
    unmount() {
      mounted = false;
    },
    isMounted() {
      return mounted;
    },
    send(
      rawText: string,
      fetchImpl: typeof fetch,
      overrides?: Partial<Parameters<typeof sendAssistantChatMessage>[0]>
    ) {
      const trackWrite = () => {
        if (!mounted) state.postUnmountWrites += 1;
      };
      return sendAssistantChatMessage({
        rawText,
        freshContext: extractAssistantPageContext({
          pathname: '/smartphones/iphone-16-pro',
          locale: 'vi',
        }),
        abortRef: state.abortRef,
        sessionIdRef: state.sessionIdRef,
        activeRunIdRef: state.activeRunIdRef,
        callerTierRef: state.callerTierRef,
        persistSessionId: (sid) => {
          trackWrite();
          state.sessionIdRef.current = sid;
          state.persistedSessionId = sid;
        },
        setContext: () => {
          trackWrite();
        },
        setNotice: (next) => {
          trackWrite();
          state.notice = next;
        },
        setDraft: (updater) => {
          trackWrite();
          state.draft =
            typeof updater === 'function' ? updater(state.draft) : updater;
        },
        setStreaming: (next) => {
          trackWrite();
          state.streaming = next;
        },
        setMessages: (updater) => {
          trackWrite();
          state.messages =
            typeof updater === 'function' ? updater(state.messages) : updater;
        },
        setCallerTier: (next) => {
          trackWrite();
          state.callerTier = next;
        },
        isMounted: () => mounted,
        fetchImpl,
        ...overrides,
      });
    },
  };
  return state;
}

function withMockWindowStorage<T>(fn: () => Promise<T>): Promise<T> {
  const store = new Map<string, string>();
  const mockLocalStorage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: mockLocalStorage,
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return fn().finally(() => {
    for (const entry of getWatchlist()) {
      removeWatchlistItem(entry.slug);
    }
    store.clear();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
}

describe('AssistantSidebar Wave 149 response metadata and bounded JSON reader', () => {
  it('guards non-object, revoked Proxy, throwing getters, redirects, opaque types, and mismatched ok/status', () => {
    assert.equal(readSafeAssistantResponseMeta(null).valid, false);
    assert.equal(readSafeAssistantResponseMeta(undefined).valid, false);
    assert.equal(readSafeAssistantResponseMeta('bad').valid, false);

    const revoked = Proxy.revocable({ ok: true, status: 200 }, {});
    revoked.revoke();
    assert.equal(readSafeAssistantResponseMeta(revoked.proxy).valid, false);

    const throwingOk = Object.defineProperty({}, 'ok', {
      get() {
        throw new Error('boom ok');
      },
    });
    assert.equal(readSafeAssistantResponseMeta(throwingOk).valid, false);

    const throwingStatus = {
      ok: true,
      get status() {
        throw new Error('boom status');
      },
    };
    assert.equal(readSafeAssistantResponseMeta(throwingStatus).valid, false);

    const throwingHeaders = {
      ok: true,
      status: 200,
      get headers() {
        throw new Error('boom headers');
      },
    };
    assert.equal(readSafeAssistantResponseMeta(throwingHeaders).valid, false);

    assert.equal(
      readSafeAssistantResponseMeta({
        ok: true,
        status: 200,
        type: 'opaque',
      }).valid,
      false
    );
    assert.equal(
      readSafeAssistantResponseMeta({
        ok: true,
        status: 200,
        type: 'opaqueredirect',
      }).valid,
      false
    );
    assert.equal(
      readSafeAssistantResponseMeta({
        ok: true,
        status: 200,
        redirected: true,
      }).valid,
      false
    );
    assert.equal(
      readSafeAssistantResponseMeta({ ok: false, status: 302 }).valid,
      false
    );
    assert.equal(
      readSafeAssistantResponseMeta({ ok: true, status: 500 }).valid,
      false
    );
    assert.equal(
      readSafeAssistantResponseMeta({ ok: false, status: 200 }).valid,
      false
    );

    const noContent204 = readSafeAssistantResponseMeta(
      new Response(null, { status: 204 })
    );
    assert.equal(noContent204.valid, true);
    assert.equal(noContent204.isNoContent, true);

    const resetContent205 = readSafeAssistantResponseMeta(
      new Response(null, { status: 205 })
    );
    assert.equal(resetContent205.valid, true);
    assert.equal(resetContent205.isNoContent, true);
  });

  it('rejects HTTP 204/205, non-JSON Content-Type, and invalid/oversized Content-Length while cancelling unread bodies', async () => {
    for (const status of [204, 205] as const) {
      const mock = makeMockResponse({
        ok: true,
        status,
        headers: { 'Content-Type': 'application/json' },
      });
      const res = await readBoundedAssistantJsonResponse(mock.response, 4096);
      assert.deepEqual(res, {
        ok: false,
        reason: 'no_content',
        aborted: false,
      });
      assert.equal(mock.getBodyCancelCount(), 1);
    }

    for (const badCt of [
      'text/html; charset=utf-8',
      'text/plain',
      'text/event-stream',
      'application/json, text/html',
      'application/json\r\nX-Injected: 1',
      `application/json; p=${'a'.repeat(600)}`,
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'content-type' ? badCt : null,
        } as unknown as Headers,
      });
      const res = await readBoundedAssistantJsonResponse(mock.response, 4096);
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'invalid_content_type');
      assert.equal(mock.getBodyCancelCount(), 1);
    }

    for (const badCl of ['5000', '-1', '100, 100', '1e3', '0x10', 'abc']) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => {
            if (name.toLowerCase() === 'content-type') {
              return 'application/json';
            }
            if (name.toLowerCase() === 'content-length') {
              return badCl;
            }
            return null;
          },
        } as unknown as Headers,
      });
      const res = await readBoundedAssistantJsonResponse(mock.response, 4096);
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'too_large');
      assert.equal(mock.getBodyCancelCount(), 1);
    }

    // Valid +json media type succeeds and strips unsafe prototype keys.
    const validPlusJson = new Response(
      '{"ok":true,"__proto__":{"polluted":1},"nested":{"constructor":"x","val":42}}',
      {
        status: 200,
        headers: { 'Content-Type': 'application/problem+json; charset=utf-8' },
      }
    );
    const parsed = await readBoundedAssistantJsonResponse(validPlusJson, 4096);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      const obj = parsed.value as Record<string, unknown>;
      assert.equal(Object.hasOwn(obj, '__proto__'), false);
      assert.equal(
        Object.hasOwn(obj.nested as Record<string, unknown>, 'constructor'),
        false
      );
      assert.equal((obj.nested as Record<string, unknown>).val, 42);
    }
  });

  it('enforces UTF-8 byte caps on streamed bodies and text()/json() fallbacks with non-blocking reader teardown', async () => {
    const encoder = new TextEncoder();
    // Multi-byte Vietnamese text: 20 chars -> ~46+ UTF-8 bytes > 32 byte cap.
    const utf8Text = JSON.stringify({ note: 'Điện thoại giá tốt nhất' });
    const bytes = encoder.encode(utf8Text);
    assert.ok(utf8Text.length < bytes.byteLength);

    const tracked = makeCancelTrackedStream(
      [bytes.slice(0, 16), bytes.slice(16)],
      { hangingCancel: true, throwingReleaseLock: true }
    );
    const streamResp = makeMockResponse({
      ok: true,
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: tracked.stream,
    });
    const streamRes = await readBoundedAssistantJsonResponse(
      streamResp.response,
      32
    );
    assert.deepEqual(streamRes, {
      ok: false,
      reason: 'too_large',
      aborted: false,
    });
    assert.equal(tracked.getReaderCancelCount(), 1);
    assert.equal(tracked.getReleaseLockCount(), 1);

    // Synthetic text() fallback enforces UTF-8 byte cap even when JS string length <= maxBytes.
    const textFallbackResp = makeMockResponse({
      ok: true,
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: null,
      text: async () => utf8Text,
    });
    const textRes = await readBoundedAssistantJsonResponse(
      textFallbackResp.response,
      utf8Text.length
    );
    assert.deepEqual(textRes, {
      ok: false,
      reason: 'too_large',
      aborted: false,
    });

    // Synthetic json() fallback enforces UTF-8 byte cap as well.
    const jsonFallbackResp = makeMockResponse({
      ok: true,
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: null,
      json: async () => ({ note: 'Điện thoại giá tốt nhất' }),
    });
    const jsonRes = await readBoundedAssistantJsonResponse(
      jsonFallbackResp.response,
      utf8Text.length
    );
    assert.deepEqual(jsonRes, {
      ok: false,
      reason: 'too_large',
      aborted: false,
    });

    // Stalled reader.read() unblocks promptly on AbortSignal and cancels/releases reader.
    const stalled = makeCancelTrackedStream([], {
      hangAfterChunks: true,
      rejectingCancel: true,
    });
    const stalledResp = makeMockResponse({
      ok: true,
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: stalled.stream,
    });
    const ac = new AbortController();
    const pending = readBoundedAssistantJsonResponse(
      stalledResp.response,
      4096,
      ac.signal
    );
    setTimeout(() => ac.abort(), 10);
    const abortedRes = await pending;
    assert.deepEqual(abortedRes, {
      ok: false,
      reason: 'aborted',
      aborted: true,
    });
    assert.equal(stalled.getReaderCancelCount(), 1);
    assert.equal(stalled.getReleaseLockCount(), 1);

    // Invalid UTF-8 byte sequences fail closed.
    const invalidUtf8 = makeCancelTrackedStream([new Uint8Array([0xff, 0xfe])]);
    const invalidUtf8Resp = makeMockResponse({
      ok: true,
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: invalidUtf8.stream,
    });
    const invalidUtf8Res = await readBoundedAssistantJsonResponse(
      invalidUtf8Resp.response,
      1024
    );
    assert.deepEqual(invalidUtf8Res, {
      ok: false,
      reason: 'stream_error',
      aborted: false,
    });
  });
});

describe('AssistantSidebar Wave 149 sendAssistantChatMessage hardening', () => {
  it('fails closed on HTTP 204/205, non-JSON, oversized bodies, and timeouts on POST /sessions', async () => {
    for (const status of [204, 205] as const) {
      const harness = createChatHarness();
      const mock = makeMockResponse({
        ok: true,
        status,
        headers: { 'Content-Type': 'application/json' },
      });
      const calls: string[] = [];
      await harness.send('Compare flagship phones', async (input) => {
        calls.push(String(input));
        return mock.response;
      });
      assert.deepEqual(calls, ['/api/v1/rate/assistant/sessions']);
      assert.equal(mock.getBodyCancelCount(), 1);
      assert.equal(harness.messages.length, 0);
      assert.equal(harness.draft, 'Compare flagship phones');
      assert.equal(harness.notice, 'generic');
      assert.equal(harness.streaming, false);
    }

    // Non-JSON 200 on POST /sessions fails closed and cancels body.
    {
      const harness = createChatHarness();
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
      await harness.send('Check laptop deals', async () => mock.response);
      assert.equal(mock.getBodyCancelCount(), 1);
      assert.equal(harness.messages.length, 0);
      assert.equal(harness.draft, 'Check laptop deals');
      assert.equal(harness.notice, 'generic');
    }

    // 429 with text/html or huge error body still classifies quota notice without OOM.
    {
      const harness = createChatHarness({ tier: 'user' });
      const mock = makeMockResponse({
        ok: false,
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '99999999',
        },
      });
      await harness.send('Check quota handling', async () => mock.response);
      assert.equal(mock.getBodyCancelCount(), 1);
      assert.equal(harness.notice, 'user_quota');
      assert.equal(harness.draft, 'Check quota handling');
      assert.equal(harness.messages.length, 0);
    }

    // Stalled POST /sessions fetch (even ignoring AbortSignal) times out cleanly and cancels late response.
    {
      const harness = createChatHarness();
      let resolveLate!: (res: Response) => void;
      const lateMock = makeMockResponse({
        ok: true,
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
      await harness.send(
        'Timeout session creation',
        async () =>
          new Promise<Response>((resolve) => {
            resolveLate = resolve;
          }),
        { sessionTimeoutMs: 20 }
      );
      assert.equal(harness.streaming, false);
      assert.equal(harness.abortRef.current, null);
      assert.equal(harness.messages.length, 0);
      assert.equal(harness.draft, 'Timeout session creation');
      assert.equal(harness.notice, 'generic');
      resolveLate(lateMock.response);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(lateMock.getBodyCancelCount(), 1);
    }
  });

  it('fails closed on HTTP 204/205, unexpected Content-Type, oversized JSON, and timeouts on POST /messages', async () => {
    for (const status of [204, 205] as const) {
      const harness = createChatHarness({ sessionId: 'ses_msg_204_test' });
      const mock = makeMockResponse({
        ok: true,
        status,
        headers: { 'Content-Type': 'application/json' },
      });
      await harness.send('Check 204 message', async () => mock.response);
      assert.equal(mock.getBodyCancelCount(), 1);
      assert.equal(harness.messages.length, 0);
      assert.equal(harness.draft, 'Check 204 message');
      assert.equal(harness.notice, 'generic');
      assert.equal(harness.streaming, false);
    }

    // Unexpected text/html Content-Type on 200 POST /messages fails closed.
    {
      const harness = createChatHarness({ sessionId: 'ses_msg_html_test' });
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
      await harness.send('Check html message', async () => mock.response);
      assert.equal(mock.getBodyCancelCount(), 1);
      assert.equal(harness.messages.length, 0);
      assert.equal(harness.draft, 'Check html message');
      assert.equal(harness.notice, 'generic');
    }

    // Oversized JSON fallback on POST /messages rejects cleanly.
    {
      const harness = createChatHarness({ sessionId: 'ses_msg_big_json' });
      const encoder = new TextEncoder();
      const bigPayload = encoder.encode(
        JSON.stringify({ ok: true, text: 'x'.repeat(256) })
      );
      const tracked = makeCancelTrackedStream([bigPayload]);
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: tracked.stream,
      });
      await harness.send('Check oversized json', async () => mock.response, {
        maxJsonBytes: 64,
      });
      assert.equal(tracked.getReaderCancelCount(), 1);
      assert.equal(tracked.getReleaseLockCount(), 1);
      assert.equal(harness.messages.length, 0);
      assert.equal(harness.draft, 'Check oversized json');
      assert.equal(harness.notice, 'generic');
    }

    // Stalled POST /messages fetch times out cleanly and clears streaming state.
    {
      const harness = createChatHarness({ sessionId: 'ses_msg_timeout' });
      await harness.send(
        'Check message timeout',
        async () => new Promise<Response>(() => {}),
        { messageTimeoutMs: 20 }
      );
      assert.equal(harness.streaming, false);
      assert.equal(harness.abortRef.current, null);
      assert.equal(harness.messages.length, 0);
      assert.equal(harness.draft, 'Check message timeout');
      assert.equal(harness.notice, 'generic');
    }
  });

  it('enforces total SSE byte cap, sseBuffer cap, and SSE idle timeout while preserving partial output or rolling back zero output', async () => {
    const encoder = new TextEncoder();

    // 1. SSE total byte overflow BEFORE any content rolls back and restores draft.
    {
      const harness = createChatHarness({ sessionId: 'ses_sse_zero_cap' });
      const tracked = makeCancelTrackedStream([
        encoder.encode(`: ${'a'.repeat(120)}\n\n`),
      ]);
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        body: tracked.stream,
      });
      await harness.send(
        'Zero output SSE overflow',
        async () => mock.response,
        {
          maxSseBytes: 64,
        }
      );
      assert.equal(tracked.getReaderCancelCount(), 1);
      assert.equal(tracked.getReleaseLockCount(), 1);
      assert.equal(harness.messages.length, 0);
      assert.equal(harness.draft, 'Zero output SSE overflow');
      assert.equal(harness.notice, 'generic');
      assert.equal(harness.streaming, false);
    }

    // 2. SSE total byte overflow AFTER partial content cancels reader, sends best-effort interrupt, and preserves partial reply.
    {
      const harness = createChatHarness({ sessionId: 'ses_sse_partial_cap' });
      const chunk1 = encoder.encode(
        'event: session.status_running\ndata: {"type":"session.status_running","run_id":"run_cap_01"}\n\n' +
          'event: agent.message_delta\ndata: {"type":"agent.message_delta","text":"Partial ★ 4.8 reply"}\n\n'
      );
      const chunk2 = encoder.encode(
        `event: agent.message_delta\ndata: {"type":"agent.message_delta","text":"${'z'.repeat(200)}"}\n\n`
      );
      const tracked = makeCancelTrackedStream([chunk1, chunk2], {
        hangingCancel: true,
      });
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        body: tracked.stream,
      });
      const interruptBodies: Array<Record<string, unknown>> = [];
      const interruptResp = makeMockResponse({ ok: true, status: 200 });
      await harness.send(
        'Partial SSE byte overflow',
        async (input, init) => {
          if (String(input) === '/api/v1/rate/assistant/interrupt') {
            interruptBodies.push(
              JSON.parse(String(init?.body)) as Record<string, unknown>
            );
            return interruptResp.response;
          }
          return mock.response;
        },
        { maxSseBytes: chunk1.byteLength + 20 }
      );
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(tracked.getReaderCancelCount(), 1);
      assert.equal(tracked.getReleaseLockCount(), 1);
      assert.deepEqual(interruptBodies, [
        { sessionId: 'ses_sse_partial_cap', runId: 'run_cap_01' },
      ]);
      assert.equal(interruptResp.getBodyCancelCount(), 1);
      assert.equal(harness.messages.length, 2);
      assert.equal(harness.messages[1]?.content, 'Partial ★ 4.8 reply');
      assert.equal(harness.draft, '');
      assert.equal(harness.notice, 'generic');
      assert.equal(harness.streaming, false);
    }

    // 3. Undelimited sseBuffer overflow cancels reader, sends interrupt if run_id is active, and fails cleanly.
    {
      const harness = createChatHarness({ sessionId: 'ses_sse_buffer_cap' });
      const tracked = makeCancelTrackedStream([
        encoder.encode(
          'event: session.status_running\ndata: {"type":"session.status_running","run_id":"run_buf_01"}\n\n'
        ),
        encoder.encode('data: ' + 'x'.repeat(50)),
        encoder.encode('y'.repeat(50)),
      ]);
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        body: tracked.stream,
      });
      const interruptBodies: Array<Record<string, unknown>> = [];
      await harness.send(
        'Buffer cap test',
        async (input, init) => {
          if (String(input) === '/api/v1/rate/assistant/interrupt') {
            interruptBodies.push(
              JSON.parse(String(init?.body)) as Record<string, unknown>
            );
            return new Response(null, { status: 200 });
          }
          return mock.response;
        },
        {
          maxSseBytes: 4096,
          maxSseBufferChars: 96,
        }
      );
      assert.equal(tracked.getReaderCancelCount(), 1);
      assert.equal(tracked.getReleaseLockCount(), 1);
      assert.deepEqual(interruptBodies, [
        { sessionId: 'ses_sse_buffer_cap', runId: 'run_buf_01' },
      ]);
      assert.equal(harness.messages.length, 0);
      assert.equal(harness.draft, 'Buffer cap test');
      assert.equal(harness.notice, 'generic');
      assert.equal(harness.streaming, false);
    }

    // 4. SSE idle timeout unblocks stalled mid-stream reader, sends best-effort interrupt, and preserves partial output.
    {
      const harness = createChatHarness({ sessionId: 'ses_sse_idle_timeout' });
      const chunk1 = encoder.encode(
        'event: session.status_running\ndata: {"type":"session.status_running","run_id":"run_idle_01"}\n\n' +
          'event: agent.message_delta\ndata: {"type":"agent.message_delta","text":"Before stall ★ 4.5"}\n\n'
      );
      const tracked = makeCancelTrackedStream([chunk1], {
        hangAfterChunks: true,
      });
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        body: tracked.stream,
      });
      const interruptBodies: Array<Record<string, unknown>> = [];
      const interruptResp = makeMockResponse({ ok: true, status: 200 });
      await harness.send(
        'Stalled SSE stream',
        async (input, init) => {
          if (String(input) === '/api/v1/rate/assistant/interrupt') {
            interruptBodies.push(
              JSON.parse(String(init?.body)) as Record<string, unknown>
            );
            return interruptResp.response;
          }
          return mock.response;
        },
        {
          messageTimeoutMs: 200,
          sseIdleTimeoutMs: 25,
        }
      );
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(tracked.getReaderCancelCount(), 1);
      assert.equal(tracked.getReleaseLockCount(), 1);
      assert.deepEqual(interruptBodies, [
        { sessionId: 'ses_sse_idle_timeout', runId: 'run_idle_01' },
      ]);
      assert.equal(interruptResp.getBodyCancelCount(), 1);
      assert.equal(harness.messages.length, 2);
      assert.equal(harness.messages[1]?.content, 'Before stall ★ 4.5');
      assert.equal(harness.notice, 'generic');
      assert.equal(harness.streaming, false);
    }

    // 5. Unmount mid-flight blocks ALL settled state updates and cancels unread response body.
    {
      const harness = createChatHarness({ sessionId: 'ses_unmount_guard' });
      let resolveFetch: ((res: Response) => void) | null = null;
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        json: async () => ({ ok: true, text: 'Late answer after unmount' }),
      });
      const promise = harness.send(
        'Send then unmount',
        async () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
        { messageTimeoutMs: 500 }
      );
      await new Promise((r) => setTimeout(r, 0));
      harness.unmount();
      assert.ok(resolveFetch);
      (resolveFetch as (res: Response) => void)(mock.response);
      await promise;
      assert.equal(mock.getBodyCancelCount(), 1);
      assert.equal(harness.postUnmountWrites, 0);
      assert.equal(harness.abortRef.current, null);
    }

    // 6. Same-tick abort while fetch resolves cancels unread response body exactly once.
    {
      const harness = createChatHarness({ sessionId: 'ses_same_tick_abort' });
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
      await harness.send('Abort same tick', async () => {
        harness.abortRef.current?.abort();
        return mock.response;
      });
      assert.equal(mock.getBodyCancelCount(), 1);
      assert.equal(harness.streaming, false);
    }
  });
});

describe('AssistantSidebar Wave 149 session history, watchlist fetch, and interrupt hardening', () => {
  it('hardens restoreAssistantSessionHistory against 204/205, non-JSON, oversize, timeouts, and post-unmount updates', async () => {
    // 1. 204/205, text/html, oversized body do not mutate messages or clear valid session.
    for (const scenario of ['204', '205', 'html', 'oversize'] as const) {
      const sessionIdRef = { current: 'ses_hist_valid_1' as string | null };
      const callerTierRef = { current: null as 'guest' | 'user' | null };
      let tierUpdates = 0;
      let msgUpdates = 0;
      let cleared = 0;
      const ac = new AbortController();

      const mock =
        scenario === '204'
          ? makeMockResponse({ ok: true, status: 204 })
          : scenario === '205'
            ? makeMockResponse({ ok: true, status: 205 })
            : scenario === 'html'
              ? makeMockResponse({
                  ok: true,
                  status: 200,
                  headers: { 'Content-Type': 'text/html' },
                })
              : makeMockResponse({
                  ok: true,
                  status: 200,
                  headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': '9999999',
                  },
                });

      await restoreAssistantSessionHistory({
        savedSessionId: 'ses_hist_valid_1',
        signal: ac.signal,
        sessionIdRef,
        callerTierRef,
        setCallerTier: () => {
          tierUpdates += 1;
        },
        setMessages: () => {
          msgUpdates += 1;
        },
        clearPersistedSession: () => {
          cleared += 1;
        },
        fetchImpl: async () => mock.response,
        maxResponseBytes: 1024,
      });

      assert.equal(mock.getBodyCancelCount(), 1, `scenario=${scenario}`);
      assert.equal(sessionIdRef.current, 'ses_hist_valid_1');
      assert.equal(tierUpdates, 0);
      assert.equal(msgUpdates, 0);
      assert.equal(cleared, 0);
    }

    // 2. Timeout unblocks stalled history restore and cancels late response body.
    {
      const sessionIdRef = { current: 'ses_hist_timeout' as string | null };
      const callerTierRef = { current: null as 'guest' | 'user' | null };
      const ac = new AbortController();
      let resolveLate!: (res: Response) => void;
      const lateMock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
      await restoreAssistantSessionHistory({
        savedSessionId: 'ses_hist_timeout',
        signal: ac.signal,
        sessionIdRef,
        callerTierRef,
        setCallerTier: () => {
          assert.fail('must not set callerTier on timeout');
        },
        setMessages: () => {
          assert.fail('must not set messages on timeout');
        },
        fetchImpl: async () =>
          new Promise<Response>((resolve) => {
            resolveLate = resolve;
          }),
        timeoutMs: 20,
      });
      resolveLate(lateMock.response);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(lateMock.getBodyCancelCount(), 1);
    }

    // 3. Unmount guard blocks 404 clearing and 200 hydration after unmount.
    {
      let mounted = true;
      const sessionIdRef = { current: 'ses_hist_unmount' as string | null };
      const callerTierRef = { current: 'user' as 'guest' | 'user' | null };
      let writesAfterUnmount = 0;
      const ac = new AbortController();
      let resolveFetch: ((res: Response) => void) | null = null;
      const mock404 = makeMockResponse({ ok: false, status: 404 });

      const pending = restoreAssistantSessionHistory({
        savedSessionId: 'ses_hist_unmount',
        signal: ac.signal,
        sessionIdRef,
        callerTierRef,
        isMounted: () => mounted,
        setCallerTier: () => {
          writesAfterUnmount += 1;
        },
        setMessages: () => {
          writesAfterUnmount += 1;
        },
        clearPersistedSession: () => {
          writesAfterUnmount += 1;
        },
        fetchImpl: async () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
        timeoutMs: 500,
      });
      await new Promise((r) => setTimeout(r, 0));
      mounted = false;
      assert.ok(resolveFetch);
      (resolveFetch as (res: Response) => void)(mock404.response);
      await pending;
      assert.equal(mock404.getBodyCancelCount(), 1);
      assert.equal(writesAfterUnmount, 0);
      assert.equal(sessionIdRef.current, 'ses_hist_unmount');
    }

    // 4. Valid bounded JSON restores tier and messages cleanly.
    {
      const sessionIdRef = { current: 'ses_hist_ok_01' as string | null };
      const callerTierRef = { current: null as 'guest' | 'user' | null };
      let restoredTier: 'guest' | 'user' | null = null;
      let restoredMsgs: AssistantChatMessage[] = [];
      const ac = new AbortController();
      await restoreAssistantSessionHistory({
        savedSessionId: 'ses_hist_ok_01',
        signal: ac.signal,
        sessionIdRef,
        callerTierRef,
        setCallerTier: (tier) => {
          restoredTier = tier;
        },
        setMessages: (updater) => {
          restoredMsgs = updater(restoredMsgs);
        },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                tier: 'user',
                events: [
                  { id: '1', type: 'user.message', content: 'Find earbuds' },
                  {
                    id: '2',
                    type: 'agent.message',
                    content: 'Top pick ★ 4.8 Sony WF-1000XM5',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          ),
      });
      assert.equal(restoredTier, 'user');
      assert.equal(callerTierRef.current, 'user');
      assert.equal(restoredMsgs.length, 2);
      assert.equal(restoredMsgs[1]?.content, 'Top pick ★ 4.8 Sony WF-1000XM5');
    }
  });

  it('hardens toggleAssistantCitedWatchlistItem against 204/205, non-JSON, byte overflow, throwing getters, and timeouts', async () => {
    await withMockWindowStorage(async () => {
      const baseItem: AssistantCitedCatalogItem = {
        slug: 'iphone-16-pro',
        name: 'iPhone 16 Pro',
        categorySlug: 'smartphones',
        categoryPath: '/smartphones',
        href: '/smartphones/iphone-16-pro',
      };
      const variantItem: AssistantCitedCatalogItem = {
        ...baseItem,
        href: '/smartphones/iphone-16-pro?v=512gb',
        variantKey: '512gb',
      };

      // 204/205 cancels unread body and never fabricates price or variant watch.
      for (const status of [204, 205] as const) {
        const mockBase = makeMockResponse({ ok: true, status });
        const baseRes = await toggleAssistantCitedWatchlistItem(baseItem, {
          fetchImpl: async () => mockBase.response,
          locale: 'vi',
        });
        assert.equal(mockBase.getBodyCancelCount(), 1);
        assert.equal(baseRes.watched, false);
        assert.equal(baseRes.needsCustomTarget, true);
        assert.equal(getWatchlist().length, 0);

        const mockVar = makeMockResponse({ ok: true, status });
        const varRes = await toggleAssistantCitedWatchlistItem(variantItem, {
          fetchImpl: async () => mockVar.response,
          locale: 'vi',
        });
        assert.equal(mockVar.getBodyCancelCount(), 1);
        assert.deepEqual(varRes, { watched: false });
      }

      // Oversized product body cancels reader cleanly without writing to watchlist.
      const encoder = new TextEncoder();
      const bigBody = encoder.encode(
        JSON.stringify({
          ok: true,
          data: {
            product: {
              slug: 'iphone-16-pro',
              name: 'iPhone 16 Pro',
              min_price: 25_000_000,
              note: 'x'.repeat(256),
            },
          },
        })
      );
      const tracked = makeCancelTrackedStream([bigBody]);
      const oversizedMock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: tracked.stream,
      });
      const oversizeRes = await toggleAssistantCitedWatchlistItem(baseItem, {
        fetchImpl: async () => oversizedMock.response,
        locale: 'vi',
        maxResponseBytes: 64,
      });
      assert.equal(tracked.getReaderCancelCount(), 1);
      assert.equal(tracked.getReleaseLockCount(), 1);
      assert.equal(oversizeRes.watched, false);
      assert.equal(oversizeRes.needsCustomTarget, true);
      assert.equal(getWatchlist().length, 0);

      // Stalled GET /products/:slug times out cleanly and cancels late response body.
      let resolveLate!: (res: Response) => void;
      const lateMock = makeMockResponse({
        ok: true,
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
      const timeoutRes = await toggleAssistantCitedWatchlistItem(variantItem, {
        fetchImpl: async () =>
          new Promise<Response>((resolve) => {
            resolveLate = resolve;
          }),
        locale: 'vi',
        timeoutMs: 20,
      });
      assert.deepEqual(timeoutRes, { watched: false });
      resolveLate(lateMock.response);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(lateMock.getBodyCancelCount(), 1);
    });
  });

  it('cancels the resolved response body in abortAssistantStreamAndInterrupt', async () => {
    const mock = makeMockResponse({
      ok: true,
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    const controller = new AbortController();
    const sent = abortAssistantStreamAndInterrupt(
      {
        abortRef: { current: controller },
        sessionIdRef: { current: 'ses_interrupt_cancel_1' },
        activeRunIdRef: { current: 'run_interrupt_cancel_1' },
      },
      async () => mock.response
    );
    assert.equal(sent, true);
    assert.equal(controller.signal.aborted, true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mock.getBodyCancelCount(), 1);
  });

  it('keeps client timeout budgets strictly above assistant server upstream budgets', () => {
    const serverSrc = readFileSync(
      join(assistantDir, '..', '..', 'server', 'rate', 'assistant-dosclaw.ts'),
      'utf8'
    );
    const upstreamMatch = serverSrc.match(
      /const DEFAULT_UPSTREAM_TIMEOUT_MS\s*=\s*([\d_]+)\s*;/
    );
    const controlMatch = serverSrc.match(
      /const DEFAULT_CONTROL_TIMEOUT_MS\s*=\s*([\d_]+)\s*;/
    );
    const retryMatch = serverSrc.match(
      /export const MAX_AGENT_STARTING_RETRY_SECONDS\s*=\s*([\d_]+)\s*;/
    );
    assert.ok(upstreamMatch, 'Expected DEFAULT_UPSTREAM_TIMEOUT_MS in server');
    assert.ok(controlMatch, 'Expected DEFAULT_CONTROL_TIMEOUT_MS in server');
    assert.ok(
      retryMatch,
      'Expected MAX_AGENT_STARTING_RETRY_SECONDS in server'
    );

    const serverUpstreamMs = Number(upstreamMatch[1]!.replace(/_/g, ''));
    const serverControlMs = Number(controlMatch[1]!.replace(/_/g, ''));
    const serverRetryMs = Number(retryMatch[1]!.replace(/_/g, '')) * 1_000;

    // POST /messages may run up to two upstream attempts separated by startup retry backoff.
    assert.ok(
      ASSISTANT_MESSAGE_FETCH_TIMEOUT_MS >=
        serverUpstreamMs * 2 + serverRetryMs + 5_000,
      `ASSISTANT_MESSAGE_FETCH_TIMEOUT_MS (${ASSISTANT_MESSAGE_FETCH_TIMEOUT_MS}) must exceed 2x upstream + retry budget`
    );
    // SSE idle timeout must exceed single upstream timeout so server UPSTREAM_TIMEOUT arrives first.
    assert.ok(
      ASSISTANT_SSE_IDLE_TIMEOUT_MS >= serverUpstreamMs + 5_000,
      `ASSISTANT_SSE_IDLE_TIMEOUT_MS (${ASSISTANT_SSE_IDLE_TIMEOUT_MS}) must exceed server upstream timeout (${serverUpstreamMs})`
    );
    // Control session fetch timeout must exceed server control timeout + startup retry window.
    assert.ok(
      ASSISTANT_SESSION_FETCH_TIMEOUT_MS >= serverControlMs * 2 + serverRetryMs,
      `ASSISTANT_SESSION_FETCH_TIMEOUT_MS (${ASSISTANT_SESSION_FETCH_TIMEOUT_MS}) must exceed server control retry budget`
    );
    assert.ok(ASSISTANT_PRODUCT_FETCH_TIMEOUT_MS >= 10_000);
    const upstreamJsonMatch = serverSrc.match(
      /const MAX_UPSTREAM_JSON_BYTES\s*=\s*([\d_]+)\s*;/
    );
    assert.ok(upstreamJsonMatch, 'Expected MAX_UPSTREAM_JSON_BYTES in server');
    const serverUpstreamJsonBytes = Number(
      upstreamJsonMatch[1]!.replace(/_/g, '')
    );
    assert.ok(
      MAX_ASSISTANT_MESSAGE_JSON_RESPONSE_BYTES > serverUpstreamJsonBytes,
      `MAX_ASSISTANT_MESSAGE_JSON_RESPONSE_BYTES (${MAX_ASSISTANT_MESSAGE_JSON_RESPONSE_BYTES}) must exceed wrapped server MAX_UPSTREAM_JSON_BYTES (${serverUpstreamJsonBytes})`
    );
  });

  it('keeps zero raw res.json()/res.text() calls and zero Unicode dashes in AssistantSidebar', () => {
    const sidebarSrc = readFileSync(
      join(assistantDir, 'AssistantSidebar.tsx'),
      'utf8'
    );
    assert.doesNotMatch(
      sidebarSrc,
      /\b(?:res|sessionRes|msgRes)\.(?:json|text)\s*\(/,
      'AssistantSidebar.tsx must not use raw unbounded res.json()/res.text()'
    );
    assert.doesNotMatch(
      sidebarSrc,
      /[\u2013\u2014]/,
      'AssistantSidebar.tsx must not contain Unicode em/en-dashes'
    );
    assert.match(sidebarSrc, /mountedRef\.current/);

    const testSrc = readFileSync(
      join(testDir, 'assistant-sidebar-wave149.test.ts'),
      'utf8'
    );
    assert.doesNotMatch(
      testSrc,
      /[\u2013\u2014]/,
      'assistant-sidebar-wave149.test.ts must not contain Unicode em/en-dashes'
    );
  });
});
