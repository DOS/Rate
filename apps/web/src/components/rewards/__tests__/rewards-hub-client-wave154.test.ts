import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  getDefaultQuestCatalog,
  getDefaultSpendUtilities,
  getRankPerksTable,
  type RewardsHubSummary,
} from '../../../lib/rewards-hub-shared';
import {
  fetchRewardsHubSummaryUpdate,
  MAX_REWARDS_HUB_RESPONSE_BYTES,
  mergeRewardsHubSummaryUpdate,
  parseRewardsHubSummaryResponse,
  REWARDS_HUB_FETCH_TIMEOUT_MS,
} from '../RewardsHubClient';

const here = path.dirname(fileURLToPath(import.meta.url));
const componentSourcePath = path.join(here, '..', 'RewardsHubClient.tsx');

function buildAuthenticatedSummary(): RewardsHubSummary {
  return {
    ok: true,
    liveSchema: true,
    authenticated: true,
    account: {
      rankTier: 'gold',
      level: 14,
      trustXp: 4280,
      nextLevelXp: 5000,
      energyCurrent: 14,
      energyMax: 20,
      energyResetsAtUtc: '00:00',
      rateAvailable: 320,
      rateLocked: 20,
      rateTotal: 340,
    },
    epoch: {
      epochNumber: 50,
      poolRate: 60000,
      status: 'open',
      startsAt: '2026-12-01T00:00:00.000Z',
      endsAt: '2026-12-08T00:00:00.000Z',
      fixedCap: true,
    },
    quests: getDefaultQuestCatalog(),
    ledger: [
      {
        id: 'led-1',
        createdAt: '2026-12-10T02:15:00.000Z',
        description: 'Super Upvote from @lan.anh',
        entryType: 'super_upvote',
        deltaRate: 4.75,
        balanceAfter: 340,
      },
    ],
    rankPerks: getRankPerksTable(),
    spendUtilities: getDefaultSpendUtilities(),
  };
}

function createSyntheticJsonMock(options: {
  readonly status?: unknown;
  readonly ok?: unknown;
  readonly type?: unknown;
  readonly contentType?: string | null;
  readonly contentLength?: string | null;
  readonly headersThrowOnLength?: boolean;
  readonly bodyUsed?: unknown;
  readonly body?: unknown;
  readonly textImpl?: () => unknown;
  readonly jsonImpl?: () => unknown;
  readonly onCancel?: () => unknown;
}): Response {
  const headers = {
    get: (name: string) => {
      const lower = name.toLowerCase();
      if (lower === 'content-type') {
        return options.contentType === undefined
          ? 'application/json; charset=utf-8'
          : options.contentType;
      }
      if (lower === 'content-length') {
        if (options.headersThrowOnLength) {
          throw new Error('content-length getter threw');
        }
        return options.contentLength ?? null;
      }
      return null;
    },
  } as unknown as Headers;

  const res: Record<string, unknown> = {
    ok: 'ok' in options ? options.ok : true,
    status: 'status' in options ? options.status : 200,
    headers,
    body:
      options.body !== undefined
        ? options.body
        : {
            cancel: () => {
              if (options.onCancel) return options.onCancel();
              return Promise.resolve();
            },
          },
  };
  if (options.type !== undefined) {
    res.type = options.type;
  }
  if (options.bodyUsed !== undefined) {
    res.bodyUsed = options.bodyUsed;
  }
  if (options.textImpl) {
    res.text = options.textImpl;
  }
  if (options.jsonImpl) {
    res.json = options.jsonImpl;
  }
  return res as unknown as Response;
}

function createExactSizedJsonPayload(targetBytes: number): string {
  const prefix = '{"ok":true,"pad":"';
  const suffix = '"}';
  const fillLen = targetBytes - prefix.length - suffix.length;
  assert.ok(fillLen >= 0);
  return `${prefix}${'a'.repeat(fillLen)}${suffix}`;
}

function createChunkedStreamResponse(options: {
  readonly chunks: readonly Uint8Array[];
  readonly contentLength?: string;
  readonly onCancel?: () => void;
}): Response {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < options.chunks.length) {
        controller.enqueue(options.chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      options.onCancel?.();
    },
  });
  const headers = new Headers({ 'content-type': 'application/json' });
  if (options.contentLength !== undefined) {
    headers.set('content-length', options.contentLength);
  }
  return new Response(stream, { status: 200, headers });
}

describe('RewardsHubClient Wave 154 constants and source guards (DOS/Rate#5453)', () => {
  it('exports MAX_REWARDS_HUB_RESPONSE_BYTES (256 KiB) and REWARDS_HUB_FETCH_TIMEOUT_MS (10s)', () => {
    assert.equal(MAX_REWARDS_HUB_RESPONSE_BYTES, 256 * 1024);
    assert.equal(REWARDS_HUB_FETCH_TIMEOUT_MS, 10_000);
  });

  it('wires readBoundedJsonResponse, timeout cleanup, strict checks, and zero em/en-dashes', () => {
    const source = readFileSync(componentSourcePath, 'utf8');
    assert.match(source, /\breadBoundedJsonResponse\b/);
    assert.match(source, /\bMAX_REWARDS_HUB_RESPONSE_BYTES\b/);
    assert.match(source, /\bREWARDS_HUB_FETCH_TIMEOUT_MS\b/);
    assert.match(source, /\bclearTimeout\b/);
    assert.match(source, /\bremoveEventListener\b/);
    assert.match(source, /Object\.is\(rawStatus,\s*-0\)/);
    assert.match(source, /Object\.getOwnPropertyDescriptor/);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(source), false);
  });
});

describe('RewardsHubClient Wave 154 bounded UTF-8 JSON reading (DOS/Rate#5453)', () => {
  it('accepts exact 256 KiB UTF-8 streamed Response and rejects 256 KiB + 1 byte stream', async () => {
    const exactJson = createExactSizedJsonPayload(
      MAX_REWARDS_HUB_RESPONSE_BYTES
    );
    const exactBytes = new TextEncoder().encode(exactJson);
    assert.equal(exactBytes.byteLength, MAX_REWARDS_HUB_RESPONSE_BYTES);

    const exactRes = createChunkedStreamResponse({
      chunks: [exactBytes.subarray(0, 65536), exactBytes.subarray(65536)],
      contentLength: String(MAX_REWARDS_HUB_RESPONSE_BYTES),
    });
    const parsedExact = await parseRewardsHubSummaryResponse(exactRes);
    assert.ok(parsedExact);
    assert.equal(parsedExact.ok, true);

    // 1 byte over cap without Content-Length must abort mid-stream and cancel reader
    const overJson = createExactSizedJsonPayload(
      MAX_REWARDS_HUB_RESPONSE_BYTES + 1
    );
    const overBytes = new TextEncoder().encode(overJson);
    let streamCancelled = 0;
    const overRes = createChunkedStreamResponse({
      chunks: [
        overBytes.subarray(0, 128 * 1024),
        overBytes.subarray(128 * 1024),
      ],
      onCancel: () => {
        streamCancelled += 1;
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(overRes), null);
    assert.equal(streamCancelled, 1);

    // Lied small Content-Length must still fail closed on actual streamed UTF-8 bytes
    let liedCancelled = 0;
    const liedRes = createChunkedStreamResponse({
      chunks: [overBytes],
      contentLength: '32',
      onCancel: () => {
        liedCancelled += 1;
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(liedRes), null);
    assert.equal(liedCancelled, 1);
  });

  it('rejects oversized or malformed Content-Length headers before reading body and cancels unread body', async () => {
    const badLengths = [
      String(MAX_REWARDS_HUB_RESPONSE_BYTES + 1),
      '-1',
      '123abc',
      '1e5',
      '100, 200',
      'Infinity',
      '9007199254740993',
      '12\r\nX-Injected: 1',
      '12\uD800',
      '9'.repeat(80),
    ];

    for (const contentLength of badLengths) {
      let cancelCount = 0;
      let readCalled = false;
      const res = createSyntheticJsonMock({
        contentLength,
        onCancel: () => {
          cancelCount += 1;
        },
        jsonImpl: async () => {
          readCalled = true;
          return { ok: true };
        },
      });
      assert.equal(
        await parseRewardsHubSummaryResponse(res),
        null,
        `expected Content-Length ${JSON.stringify(contentLength)} to be rejected`
      );
      assert.equal(readCalled, false);
      assert.equal(cancelCount, 1);
    }

    let throwingCancel = 0;
    const throwingLengthRes = createSyntheticJsonMock({
      headersThrowOnLength: true,
      onCancel: () => {
        throwingCancel += 1;
      },
      jsonImpl: async () => ({ ok: true }),
    });
    assert.equal(await parseRewardsHubSummaryResponse(throwingLengthRes), null);
    assert.equal(throwingCancel, 1);
  });

  it('rejects locked streams, already-used bodies, and malformed body descriptors without falling back', async () => {
    const lockedRes = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const reader = lockedRes.body!.getReader();
    try {
      assert.equal(lockedRes.body!.locked, true);
      assert.equal(await parseRewardsHubSummaryResponse(lockedRes), null);
    } finally {
      reader.releaseLock();
      await lockedRes.body?.cancel();
    }

    let lockedMockCancel = 0;
    let jsonCalled = false;
    const lockedMock = createSyntheticJsonMock({
      body: {
        locked: true,
        cancel: () => {
          lockedMockCancel += 1;
        },
      },
      jsonImpl: async () => {
        jsonCalled = true;
        return { ok: true };
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(lockedMock), null);
    assert.equal(jsonCalled, false);
    assert.equal(lockedMockCancel, 1);

    let bodyUsedCancel = 0;
    const bodyUsedMock = createSyntheticJsonMock({
      bodyUsed: true,
      onCancel: () => {
        bodyUsedCancel += 1;
      },
      jsonImpl: async () => {
        jsonCalled = true;
        return { ok: true };
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(bodyUsedMock), null);
    assert.equal(jsonCalled, false);
    assert.equal(bodyUsedCancel, 1);

    let badGetReaderCancel = 0;
    const badGetReaderMock = createSyntheticJsonMock({
      body: {
        getReader: 'not-a-function',
        cancel: () => {
          badGetReaderCancel += 1;
        },
      },
      jsonImpl: async () => ({ ok: true }),
    });
    assert.equal(await parseRewardsHubSummaryResponse(badGetReaderMock), null);
    assert.equal(badGetReaderCancel, 1);
  });

  it('enforces multi-byte UTF-8 caps on text() and synthetic json()-only mocks and cancels unread bodies', async () => {
    // 70,000 4-byte emoji = 140,000 UTF-16 code units (< 262,144), but 280,000 UTF-8 bytes (> 262,144)
    const multiByteOverflow = '🚀'.repeat(70_000);
    assert.ok(multiByteOverflow.length < MAX_REWARDS_HUB_RESPONSE_BYTES);
    assert.ok(
      new TextEncoder().encode(multiByteOverflow).byteLength >
        MAX_REWARDS_HUB_RESPONSE_BYTES
    );

    // 1. text() with body: null (routed via readBoundedJsonResponse)
    const nullBodyTextRes = createSyntheticJsonMock({
      body: null,
      textImpl: async () =>
        JSON.stringify({ ok: true, pad: multiByteOverflow }),
    });
    assert.equal(await parseRewardsHubSummaryResponse(nullBodyTextRes), null);

    // 2. text() with synthetic cancelable body (routed via bounded text fallback)
    let textCancel = 0;
    const nonNullTextRes = createSyntheticJsonMock({
      textImpl: async () =>
        JSON.stringify({ ok: true, pad: multiByteOverflow }),
      onCancel: () => {
        textCancel += 1;
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(nonNullTextRes), null);
    assert.equal(textCancel, 1);

    // 3. synthetic json()-only mock with multi-byte overflow
    let jsonMultiCancel = 0;
    const jsonMultiRes = createSyntheticJsonMock({
      jsonImpl: async () => ({ ok: true, pad: multiByteOverflow }),
      onCancel: () => {
        jsonMultiCancel += 1;
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(jsonMultiRes), null);
    assert.equal(jsonMultiCancel, 1);

    // 4. synthetic json()-only mock with circular object
    let circularCancel = 0;
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const circularRes = createSyntheticJsonMock({
      jsonImpl: async () => circular,
      onCancel: () => {
        circularCancel += 1;
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(circularRes), null);
    assert.equal(circularCancel, 1);

    // 5. synthetic json()-only mock with excessive nesting depth
    let deepCancel = 0;
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 40; i += 1) {
      deep = { nested: deep };
    }
    const deepRes = createSyntheticJsonMock({
      jsonImpl: async () => ({ ok: true, deep }),
      onCancel: () => {
        deepCancel += 1;
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(deepRes), null);
    assert.equal(deepCancel, 1);

    // 6. synthetic json()-only mock with huge sparse array
    let sparseCancel = 0;
    const sparseRes = createSyntheticJsonMock({
      jsonImpl: async () => ({ ok: true, arr: new Array(300_000) }),
      onCancel: () => {
        sparseCancel += 1;
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(sparseRes), null);
    assert.equal(sparseCancel, 1);
  });
});

describe('RewardsHubClient Wave 154 strict Response validation (DOS/Rate#5453)', () => {
  it('rejects primitive/null/non-object responses, non-boolean res.ok, -0 status, and opaque types', async () => {
    for (const primitive of [
      null,
      undefined,
      '200',
      200,
      true,
      () => ({ ok: true }),
    ]) {
      assert.equal(
        await parseRewardsHubSummaryResponse(primitive as unknown as Response),
        null
      );
    }

    for (const badOk of ['true', 1, {}, [], false, undefined, null]) {
      let cancelCount = 0;
      const res = createSyntheticJsonMock({
        ok: badOk,
        status: 200,
        onCancel: () => {
          cancelCount += 1;
        },
        jsonImpl: async () => ({ ok: true }),
      });
      assert.equal(await parseRewardsHubSummaryResponse(res), null);
      assert.equal(cancelCount, 1);
    }

    for (const badStatus of [
      -0,
      0,
      199,
      204,
      205,
      300,
      200.5,
      '200',
      Number.NaN,
    ]) {
      let cancelCount = 0;
      const res = createSyntheticJsonMock({
        ok: true,
        status: badStatus,
        onCancel: () => {
          cancelCount += 1;
        },
        jsonImpl: async () => ({ ok: true }),
      });
      assert.equal(await parseRewardsHubSummaryResponse(res), null);
      assert.equal(cancelCount, 1);
    }

    for (const badType of ['opaque', 'opaqueredirect', 'error', 123, null]) {
      let cancelCount = 0;
      const res = createSyntheticJsonMock({
        ok: true,
        status: 200,
        type: badType,
        onCancel: () => {
          cancelCount += 1;
        },
        jsonImpl: async () => ({ ok: true }),
      });
      assert.equal(await parseRewardsHubSummaryResponse(res), null);
      assert.equal(cancelCount, 1);
    }

    for (const goodType of ['basic', 'cors', 'default', undefined]) {
      const res = createSyntheticJsonMock({
        ok: true,
        status: 200,
        type: goodType,
        jsonImpl: async () => ({ ok: true }),
      });
      const parsed = await parseRewardsHubSummaryResponse(res);
      assert.ok(parsed);
      assert.equal(parsed.ok, true);
    }
  });
});

describe('RewardsHubClient Wave 154 linked timeout AbortController and teardown (DOS/Rate#5453)', () => {
  it('propagates caller abort to linked signal and removes caller listener cleanly in finally', async () => {
    const controller = new AbortController();
    let addedListener: EventListenerOrEventListenerObject | null = null;
    let removedListener: EventListenerOrEventListenerObject | null = null;
    const origAdd = controller.signal.addEventListener.bind(controller.signal);
    const origRemove = controller.signal.removeEventListener.bind(
      controller.signal
    );
    controller.signal.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => {
      if (type === 'abort') addedListener = listener;
      return origAdd(type, listener, options);
    }) as typeof controller.signal.addEventListener;
    controller.signal.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions
    ) => {
      if (type === 'abort') removedListener = listener;
      return origRemove(type, listener, options);
    }) as typeof controller.signal.removeEventListener;

    let capturedSignal: AbortSignal | undefined;
    let received: Record<string, unknown> | null = null;
    const ok = await fetchRewardsHubSummaryUpdate({
      signal: controller.signal,
      timeoutMs: 5_000,
      isActive: () => true,
      onSummary: (next) => {
        received = next;
      },
      fetchImpl: async (_input, init) => {
        capturedSignal = init?.signal ?? undefined;
        assert.ok(capturedSignal instanceof AbortSignal);
        assert.notEqual(capturedSignal, controller.signal);
        assert.equal(capturedSignal.aborted, false);
        return new Response(JSON.stringify(buildAuthenticatedSummary()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    assert.equal(ok, true);
    assert.ok(received);
    assert.ok(addedListener !== null);
    assert.equal(removedListener, addedListener);

    // Caller abort during in-flight fetch must abort linked signal immediately
    const caller2 = new AbortController();
    let linkedSignal2: AbortSignal | undefined;
    let onSummaryCalled = false;
    const pending = fetchRewardsHubSummaryUpdate({
      signal: caller2.signal,
      timeoutMs: 5_000,
      isActive: () => !caller2.signal.aborted,
      onSummary: () => {
        onSummaryCalled = true;
      },
      fetchImpl: (_input, init) => {
        linkedSignal2 = init?.signal ?? undefined;
        return new Promise<Response>(() => {
          // Stalled until caller aborts.
        });
      },
    });
    assert.ok(linkedSignal2 instanceof AbortSignal);
    assert.equal(linkedSignal2.aborted, false);
    caller2.abort();
    assert.equal(linkedSignal2.aborted, true);
    assert.equal(await pending, false);
    assert.equal(onSummaryCalled, false);
  });

  it('aborts stalled headers on timeout, cancels late-resolved unread body, and returns false without invoking onSummary', async () => {
    let linkedSignal: AbortSignal | undefined;
    let onSummaryCalled = false;
    let resolveLate!: (res: Response) => void;
    let lateCancelCount = 0;

    const updated = await fetchRewardsHubSummaryUpdate({
      timeoutMs: 25,
      isActive: () => true,
      onSummary: () => {
        onSummaryCalled = true;
      },
      fetchImpl: (_input, init) => {
        linkedSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveLate = resolve;
        });
      },
    });

    assert.equal(updated, false);
    assert.equal(onSummaryCalled, false);
    assert.equal(linkedSignal?.aborted, true);

    // Late response settling after timeout must have its unread body cancelled
    resolveLate(
      createSyntheticJsonMock({
        onCancel: () => {
          lateCancelCount += 1;
        },
        jsonImpl: async () => buildAuthenticatedSummary(),
      })
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(lateCancelCount, 1);
    assert.equal(onSummaryCalled, false);
  });

  it('aborts stalled streaming body on timeout, cancels stream reader, and returns false without throwing', async () => {
    let streamCancelled = 0;
    let onSummaryCalled = false;

    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {
          // Never resolves.
        });
      },
      cancel() {
        streamCancelled += 1;
      },
    });

    const updated = await fetchRewardsHubSummaryUpdate({
      timeoutMs: 25,
      isActive: () => true,
      onSummary: () => {
        onSummaryCalled = true;
      },
      fetchImpl: async () =>
        new Response(stalledStream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    assert.equal(updated, false);
    assert.equal(onSummaryCalled, false);
    assert.equal(streamCancelled, 1);
  });

  it('handles unsolicited AbortError, invalid timeoutMs values, and hostile AbortSignal without throwing', async () => {
    const caller = new AbortController();
    let onSummaryCalled = false;

    // Unsolicited AbortError while neither caller nor timeout aborted
    const unsolicitedResult = await fetchRewardsHubSummaryUpdate({
      signal: caller.signal,
      timeoutMs: 5_000,
      isActive: () => true,
      onSummary: () => {
        onSummaryCalled = true;
      },
      fetchImpl: async () => {
        throw new DOMException('The operation was aborted.', 'AbortError');
      },
    });
    assert.equal(unsolicitedResult, false);
    assert.equal(onSummaryCalled, false);
    assert.equal(caller.signal.aborted, false);

    // Invalid timeoutMs falls back safely to REWARDS_HUB_FETCH_TIMEOUT_MS (does not immediately time out)
    for (const badTimeout of [
      0,
      -10,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      let delivered = false;
      const ok = await fetchRewardsHubSummaryUpdate({
        timeoutMs: badTimeout,
        isActive: () => true,
        onSummary: () => {
          delivered = true;
        },
        fetchImpl: async () =>
          new Response(JSON.stringify(buildAuthenticatedSummary()), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      assert.equal(ok, true);
      assert.equal(delivered, true);
    }

    // Hostile AbortSignal whose addEventListener throws fails closed without calling fetch or onSummary
    let fetchCalled = false;
    const hostileSignal = {
      aborted: false,
      addEventListener() {
        throw new Error('hostile addEventListener');
      },
      removeEventListener() {
        throw new Error('hostile removeEventListener');
      },
    } as unknown as AbortSignal;
    const hostileResult = await fetchRewardsHubSummaryUpdate({
      signal: hostileSignal,
      timeoutMs: 5_000,
      isActive: () => true,
      onSummary: () => {
        onSummaryCalled = true;
      },
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(hostileResult, false);
    assert.equal(fetchCalled, false);
    assert.equal(onSummaryCalled, false);
  });
});

describe('RewardsHubClient Wave 154 own __proto__ and write-only accessor guards (DOS/Rate#5453)', () => {
  it('rejects own __proto__ and write-only accessors in parseRewardsHubSummaryResponse', async () => {
    // 1. Real JSON Response containing own "__proto__" key
    const protoJsonRes = new Response(
      '{"ok":true,"__proto__":{"polluted":true},"authenticated":true}',
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
    assert.equal(await parseRewardsHubSummaryResponse(protoJsonRes), null);

    // 2. Synthetic json() mock with non-enumerable own "__proto__"
    let protoCancel = 0;
    const protoPayload: Record<string, unknown> = { ok: true };
    Object.defineProperty(protoPayload, '__proto__', {
      value: { polluted: true },
      enumerable: false,
      configurable: true,
    });
    const protoMockRes = createSyntheticJsonMock({
      jsonImpl: async () => protoPayload,
      onCancel: () => {
        protoCancel += 1;
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(protoMockRes), null);
    assert.equal(protoCancel, 1);

    // 3. Write-only accessor on ok, degraded, and arbitrary non-enumerable key
    for (const key of ['ok', 'degraded', 'hiddenSetter']) {
      let cancelCount = 0;
      const payload: Record<string, unknown> = key === 'ok' ? {} : { ok: true };
      Object.defineProperty(payload, key, {
        set() {},
        enumerable: key !== 'hiddenSetter',
        configurable: true,
      });
      const res = createSyntheticJsonMock({
        jsonImpl: async () => payload,
        onCancel: () => {
          cancelCount += 1;
        },
      });
      assert.equal(
        await parseRewardsHubSummaryResponse(res),
        null,
        `write-only accessor on ${key} must be rejected`
      );
      assert.equal(cancelCount, 1);
    }
  });

  it('rejects own __proto__ and write-only accessors in mergeRewardsHubSummaryUpdate at top-level and nested slices', () => {
    const prev = buildAuthenticatedSummary();

    // Top-level own __proto__
    const protoNext = JSON.parse(
      JSON.stringify(prev).replace('{', '{"__proto__":{"pwned":1},')
    ) as unknown;
    assert.equal(mergeRewardsHubSummaryUpdate(prev, protoNext), prev);

    // Top-level write-only accessors on control, slice, and hidden keys
    for (const key of [
      'ok',
      'degraded',
      'epochDegraded',
      'questsDegraded',
      'liveSchema',
      'authenticated',
      'account',
      'hiddenWriteOnly',
    ]) {
      const next: Record<string, unknown> = {
        ...prev,
        epoch: { ...prev.epoch, epochNumber: 99 },
      };
      delete next[key];
      Object.defineProperty(next, key, {
        set() {},
        enumerable: key !== 'hiddenWriteOnly',
        configurable: true,
      });
      assert.equal(
        mergeRewardsHubSummaryUpdate(prev, next),
        prev,
        `top-level write-only accessor on ${key} must return prev`
      );
    }

    // Nested own __proto__ in account and epoch preserves prev slices
    const protoAccount = JSON.parse(
      JSON.stringify(prev.account).replace('{', '{"__proto__":{"x":1},')
    );
    const protoEpoch = JSON.parse(
      JSON.stringify(prev.epoch).replace('{', '{"__proto__":{"x":1},')
    );
    const mergedNestedProto = mergeRewardsHubSummaryUpdate(prev, {
      ...prev,
      account: protoAccount,
      epoch: protoEpoch,
    });
    assert.equal(mergedNestedProto.account, prev.account);
    assert.equal(mergedNestedProto.epoch, prev.epoch);

    // Nested write-only accessors in account.energyResetsAtUtc, epoch.fixedCap, and ledger[0].balanceAfter
    const writeOnlyAccount: Record<string, unknown> = { ...prev.account! };
    delete writeOnlyAccount.energyResetsAtUtc;
    Object.defineProperty(writeOnlyAccount, 'energyResetsAtUtc', {
      set() {},
      enumerable: true,
      configurable: true,
    });

    const writeOnlyEpoch: Record<string, unknown> = {
      ...prev.epoch,
      epochNumber: 77,
    };
    delete writeOnlyEpoch.fixedCap;
    Object.defineProperty(writeOnlyEpoch, 'fixedCap', {
      set() {},
      enumerable: true,
      configurable: true,
    });

    const writeOnlyLedgerEntry: Record<string, unknown> = {
      ...prev.ledger[0]!,
      id: 'led-write-only',
    };
    delete writeOnlyLedgerEntry.balanceAfter;
    Object.defineProperty(writeOnlyLedgerEntry, 'balanceAfter', {
      set() {},
      enumerable: true,
      configurable: true,
    });

    const mergedNestedWriteOnly = mergeRewardsHubSummaryUpdate(prev, {
      ...prev,
      account: writeOnlyAccount,
      epoch: writeOnlyEpoch,
      ledger: [writeOnlyLedgerEntry],
    });
    assert.equal(mergedNestedWriteOnly.account, prev.account);
    assert.equal(mergedNestedWriteOnly.epoch, prev.epoch);
    assert.equal(mergedNestedWriteOnly.ledger, prev.ledger);

    // Descriptor checks stay immune even if Object.prototype.value or .get is polluted
    const pollutedWriteOnlyNext: Record<string, unknown> = { ...prev };
    delete pollutedWriteOnlyNext.degraded;
    Object.defineProperty(pollutedWriteOnlyNext, 'degraded', {
      set() {},
      enumerable: true,
      configurable: true,
    });
    const objProto = Object.prototype as Record<string, unknown>;
    const prevValueDesc = Object.getOwnPropertyDescriptor(objProto, 'value');
    const prevGetDesc = Object.getOwnPropertyDescriptor(objProto, 'get');
    Object.defineProperty(objProto, 'value', {
      value: true,
      configurable: true,
      writable: true,
      enumerable: false,
    });
    Object.defineProperty(objProto, 'get', {
      value: () => true,
      configurable: true,
      writable: true,
      enumerable: false,
    });
    try {
      assert.equal(
        mergeRewardsHubSummaryUpdate(prev, pollutedWriteOnlyNext),
        prev
      );
    } finally {
      if (prevValueDesc) {
        Object.defineProperty(objProto, 'value', prevValueDesc);
      } else {
        delete objProto.value;
      }
      if (prevGetDesc) {
        Object.defineProperty(objProto, 'get', prevGetDesc);
      } else {
        delete objProto.get;
      }
    }
  });
});
