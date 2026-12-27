import assert from 'node:assert/strict';
import {
  BREVO_DEFAULT_TIMEOUT_MS,
  BREVO_MAX_TIMEOUT_MS,
  BREVO_MIN_TIMEOUT_MS,
  BREVO_SMTP_EMAIL_URL,
  MAX_RESPONSE_BODY_BYTES,
  classifyNetworkException,
  extractBrevoMessageIdFromPayload,
  readBrevoMessageId,
  sendBrevoOnboardingEmail,
  type BrevoSendInput,
  type BrevoSendOptions,
} from '../brevo-client';

const SAMPLE_INPUT: BrevoSendInput = {
  apiKey: ['xkeysib', 'synthetic', 'wave154', 'key'].join('-'),
  from: 'Rate <hi@rate.vn>',
  replyTo: 'hi@rate.vn',
  toEmail: 'buyer@example.com',
  toName: 'Minh Nguyen',
  subject: 'Welcome to Rate',
  htmlContent: '<p>Hello</p>',
  textContent: 'Hello',
  unsubscribeUrl:
    'https://rate.vn/api/v1/rate/email/unsubscribe?token=v1.abc.def&locale=en',
  locale: 'en',
};

function makeTrackedStream(chunks: Uint8Array[]): {
  stream: ReadableStream<Uint8Array>;
  getPullCount: () => number;
  wasCancelled: () => boolean;
} {
  let index = 0;
  let pullCount = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pullCount += 1;
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    stream,
    getPullCount: () => pullCount,
    wasCancelled: () => cancelled,
  };
}

function makeStalledStream(firstChunk?: Uint8Array): {
  stream: ReadableStream<Uint8Array>;
  wasCancelled: () => boolean;
} {
  let sentFirst = false;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (firstChunk && !sentFirst) {
        sentFirst = true;
        controller.enqueue(firstChunk);
        return;
      }
      return new Promise(() => {
        // Intentionally never settles unless cancelled.
      });
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    stream,
    wasCancelled: () => cancelled,
  };
}

function makeExactByteJson(byteLength: number, messageId: string): string {
  const prefix = `{"messageId":${JSON.stringify(messageId)},"pad":"`;
  const suffix = '"}';
  const padLen = byteLength - Buffer.byteLength(prefix + suffix, 'utf8');
  assert.ok(padLen >= 0, 'byteLength must accommodate JSON wrapper');
  return `${prefix}${'a'.repeat(padLen)}${suffix}`;
}

async function runTests() {
  // 1. Bounded UTF-8 ReadableStream: exact 4096-byte boundary succeeds
  {
    const exactJson = makeExactByteJson(
      MAX_RESPONSE_BODY_BYTES,
      '<exact-4096@brevo>'
    );
    assert.equal(Buffer.byteLength(exactJson, 'utf8'), MAX_RESPONSE_BODY_BYTES);
    const bytes = new TextEncoder().encode(exactJson);
    const tracked = makeTrackedStream([
      bytes.slice(0, 2000),
      bytes.slice(2000),
    ]);
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () =>
        new Response(tracked.stream, {
          status: 201,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(MAX_RESPONSE_BODY_BYTES),
          },
        }),
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: '<exact-4096@brevo>',
    });
    assert.equal(tracked.wasCancelled(), false);
  }

  // 2. Bounded UTF-8 ReadableStream: 4097 bytes cancels stream and stops pulling
  {
    const chunks = [
      new Uint8Array(2048).fill(0x61),
      new Uint8Array(2049).fill(0x62),
      ...Array.from({ length: 8 }, () => new Uint8Array(1024).fill(0x63)),
    ];
    const tracked = makeTrackedStream(chunks);
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => new Response(tracked.stream, { status: 201 }),
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });
    assert.equal(tracked.wasCancelled(), true);
    assert.ok(
      tracked.getPullCount() <= 3,
      `expected early stop, got ${tracked.getPullCount()} pulls`
    );
  }

  // 3. Multi-byte UTF-8 stream (< 4096 code units, > 4096 UTF-8 bytes) rejected & cancelled
  {
    // Each Vietnamese char 'ệ' is 3 UTF-8 bytes, 1 UTF-16 code unit.
    const multiByteBody = JSON.stringify({
      messageId: '<utf8-over@brevo>',
      note: 'ệ'.repeat(1400),
    });
    assert.ok(multiByteBody.length < MAX_RESPONSE_BODY_BYTES);
    assert.ok(
      Buffer.byteLength(multiByteBody, 'utf8') > MAX_RESPONSE_BODY_BYTES
    );
    const tracked = makeTrackedStream([
      new TextEncoder().encode(multiByteBody),
      new Uint8Array(16).fill(0x20),
    ]);
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => new Response(tracked.stream, { status: 201 }),
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });
    assert.equal(tracked.wasCancelled(), true);
  }

  // 4. Split multi-byte UTF-8 character across chunk boundary within cap decodes cleanly
  {
    const json = JSON.stringify({
      messageId: '<split-utf8@brevo>',
      label: 'Chào mừng 🚀',
    });
    const fullBytes = new TextEncoder().encode(json);
    const splitAt = fullBytes.length - 4;
    const tracked = makeTrackedStream([
      fullBytes.slice(0, splitAt),
      fullBytes.slice(splitAt),
    ]);
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => new Response(tracked.stream, { status: 201 }),
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: '<split-utf8@brevo>',
    });
  }

  // 5. Invalid UTF-8 bytes in stream fail closed to null providerMessageId
  {
    const badBytes = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
    const tracked = makeTrackedStream([badBytes]);
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => new Response(tracked.stream, { status: 201 }),
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });
  }

  // 6. Content-Length pre-check rejects oversized/malformed/0 without reading stream or text()
  for (const contentLength of [
    String(MAX_RESPONSE_BODY_BYTES + 1),
    '99999999999999999999',
    '-1',
    '1e5',
    'abc',
    '0',
    '10\u0000',
    '10\uD800',
  ]) {
    let getReaderCalled = false;
    let cancelCalled = false;
    let textCalled = false;
    const fakeRes = {
      status: 201,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length' ? contentLength : null,
      },
      body: {
        getReader() {
          getReaderCalled = true;
          throw new Error('should not call getReader');
        },
        cancel() {
          cancelCalled = true;
          return Promise.resolve();
        },
      },
      text: async () => {
        textCalled = true;
        return '{"messageId":"<should-not-read>"}';
      },
    } as unknown as Response;

    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => fakeRes,
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });
    assert.equal(getReaderCalled, false, `content-length=${contentLength}`);
    assert.equal(textCalled, false, `content-length=${contentLength}`);
    assert.equal(cancelCalled, true, `content-length=${contentLength}`);
  }

  // 7. Lying Content-Length (claims 10, streams 5000 bytes) still cancelled at 4096 cap
  {
    const tracked = makeTrackedStream([
      new Uint8Array(5000).fill(0x78),
      new Uint8Array(16).fill(0x79),
    ]);
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () =>
        new Response(tracked.stream, {
          status: 201,
          headers: { 'Content-Length': '10' },
        }),
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });
    assert.equal(tracked.wasCancelled(), true);
  }

  // 8. .text() fallback enforces true UTF-8 byte cap (multi-byte overflow rejected)
  {
    const multiByteBody = JSON.stringify({
      messageId: '<text-utf8-over@brevo>',
      note: 'ệ'.repeat(1400),
    });
    assert.ok(multiByteBody.length < MAX_RESPONSE_BODY_BYTES);
    assert.ok(
      Buffer.byteLength(multiByteBody, 'utf8') > MAX_RESPONSE_BODY_BYTES
    );

    const fakeRes = {
      status: 201,
      body: null,
      text: async () => multiByteBody,
    } as unknown as Response;

    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => fakeRes,
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });
  }

  // 9. .text() fallback succeeds at exact 4096 UTF-8 bytes
  {
    const exactJson = makeExactByteJson(
      MAX_RESPONSE_BODY_BYTES,
      '<text-exact@brevo>'
    );
    const fakeRes = {
      status: 201,
      body: null,
      text: async () => exactJson,
    } as unknown as Response;
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => fakeRes,
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: '<text-exact@brevo>',
    });
  }

  // 10. Locked stream or throwing body getter fails closed without falling back to .text()
  {
    let textCalled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('{"messageId":"<locked>"}')
        );
        controller.close();
      },
    });
    const res = new Response(stream, { status: 201 });
    const externalReader = res.body!.getReader();
    const origText = res.text.bind(res);
    Object.defineProperty(res, 'text', {
      value: async () => {
        textCalled = true;
        return origText();
      },
    });
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => res,
    });
    externalReader.releaseLock();
    await res.body!.cancel().catch(() => {});
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });
    assert.equal(textCalled, false);
  }

  {
    let textCalled = false;
    const throwingBodyRes = {
      status: 201,
      get body() {
        throw new Error('body getter boom');
      },
      text: async () => {
        textCalled = true;
        return '{"messageId":"<should-not-use>"}';
      },
    } as unknown as Response;
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => throwingBodyRes,
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });
    assert.equal(textCalled, false);
  }

  // 11. Own __proto__, non-plain, prototype-chain, write-only, and throwing messageId rejected
  {
    const protoJson =
      '{"__proto__":{"polluted":true},"messageId":"<evil@brevo>"}';
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () =>
        new Response(protoJson, {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });

    class CustomPayload {
      messageId = '<class-instance@brevo>';
    }
    const writeOnlyPayload = Object.defineProperty({}, 'messageId', {
      set(_v: unknown) {},
      enumerable: true,
      configurable: true,
    });
    const throwingPayload = Object.defineProperty({}, 'messageId', {
      get() {
        throw new Error('getter boom');
      },
      enumerable: true,
      configurable: true,
    });
    const inheritedPayload = Object.create({
      messageId: '<inherited@brevo>',
    });

    assert.equal(extractBrevoMessageIdFromPayload(new CustomPayload()), null);
    assert.equal(extractBrevoMessageIdFromPayload(writeOnlyPayload), null);
    assert.equal(extractBrevoMessageIdFromPayload(throwingPayload), null);
    assert.equal(extractBrevoMessageIdFromPayload(inheritedPayload), null);
    assert.equal(extractBrevoMessageIdFromPayload(['<arr>']), null);
    assert.equal(extractBrevoMessageIdFromPayload(null), null);
    assert.equal(
      extractBrevoMessageIdFromPayload({ messageId: '<valid@brevo>' }),
      '<valid@brevo>'
    );
  }

  // 12. HTTP 204 skips body read and cancels unread body
  {
    let getReaderCalled = false;
    let cancelCalled = false;
    let textCalled = false;
    const fake204 = {
      status: 204,
      body: {
        getReader() {
          getReaderCalled = true;
          throw new Error('should not read 204 body');
        },
        cancel() {
          cancelCalled = true;
          return Promise.resolve();
        },
      },
      text: async () => {
        textCalled = true;
        return '{"messageId":"<never>"}';
      },
    } as unknown as Response;

    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => fake204,
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 204,
      providerMessageId: null,
    });
    assert.equal(getReaderCalled, false);
    assert.equal(textCalled, false);
    assert.equal(cancelCalled, true);
  }

  // 13. HTTP 205, 1xx, 3xx, 5xx -> unknown with unread body cancelled (never reads PII)
  for (const status of [100, 102, 205, 301, 302, 304, 307, 500, 502, 503]) {
    let cancelCalled = false;
    let textCalled = false;
    const fakeRes = {
      status,
      body: {
        cancel() {
          cancelCalled = true;
          return Promise.resolve();
        },
      },
      text: async () => {
        textCalled = true;
        return 'buyer@example.com secret pii';
      },
    } as unknown as Response;

    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => fakeRes,
    });
    assert.deepEqual(out, {
      status: 'unknown',
      httpStatus: status,
      errorCode: `HTTP_${status}`,
    });
    assert.equal(cancelCalled, true, `status=${status}`);
    assert.equal(textCalled, false, `status=${status}`);
  }

  // 14. Invalid / unreadable res and res.status -> unknown INVALID_RESPONSE (never throws)
  {
    const throwingProtoProxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') return undefined;
          throw new Error('proxy get boom');
        },
        getPrototypeOf() {
          throw new Error('proxy proto boom');
        },
      }
    );

    const invalidResponses: unknown[] = [
      null,
      undefined,
      '200',
      200,
      [],
      throwingProtoProxy,
      { status: -0 },
      { status: 0 },
      { status: 99 },
      { status: 600 },
      { status: Number.NaN },
      { status: Number.POSITIVE_INFINITY },
      { status: 200.5 },
      { status: '201' },
      Object.defineProperty({}, 'status', {
        get() {
          throw new Error('status getter boom');
        },
      }),
      Object.defineProperty({}, 'status', {
        set(_v: unknown) {},
      }),
      Object.create({ status: 201 }),
      JSON.parse('{"__proto__":{},"status":201}'),
    ];

    for (const badRes of invalidResponses) {
      const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
        fetchImpl: async () => badRes as Response,
      });
      assert.deepEqual(out, {
        status: 'unknown',
        errorCode: 'INVALID_RESPONSE',
      });
    }

    // Revoked proxy returned from async fetchImpl rejects on .then -> unknown
    const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedOut = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => revokedProxy as Response,
    });
    assert.deepEqual(revokedOut, {
      status: 'unknown',
      errorCode: 'NETWORK_AMBIGUOUS',
    });

    // Throwing status getter still cancels unread body best-effort
    let cancelCalled = false;
    const throwingStatusWithBody = {
      get status() {
        throw new Error('status boom');
      },
      body: {
        cancel() {
          cancelCalled = true;
          return Promise.resolve();
        },
      },
    } as unknown as Response;
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      fetchImpl: async () => throwingStatusWithBody,
    });
    assert.deepEqual(out, {
      status: 'unknown',
      errorCode: 'INVALID_RESPONSE',
    });
    assert.equal(cancelCalled, true);
  }

  // 15. Per-request AbortController timeout spans fetchImpl AND readBrevoMessageId, with finally clearTimeout
  {
    // 15a. Timeout fires during fetchImpl (even when fetchImpl ignores signal), late response body cancelled
    let signalAborted = false;
    let lateBodyCancelled = false;
    let resolveLateFetch: ((res: Response) => void) | null = null;
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      timeoutMs: 50,
      fetchImpl: (_url, init) => {
        init?.signal?.addEventListener('abort', () => {
          signalAborted = true;
        });
        return new Promise<Response>((resolve) => {
          resolveLateFetch = resolve;
        });
      },
    });
    assert.deepEqual(out, { status: 'unknown', errorCode: 'TIMEOUT' });
    assert.equal(signalAborted, true);

    // Resolve fetch late and verify its body is cancelled best-effort
    assert.ok(resolveLateFetch);
    (resolveLateFetch as (res: Response) => void)({
      status: 201,
      body: {
        cancel() {
          lateBodyCancelled = true;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateBodyCancelled, true);
  }

  {
    // 15b. Timeout fires during stalled ReadableStream body read after 201 headers
    const stalled = makeStalledStream(
      new TextEncoder().encode('{"messageId":"<partial')
    );
    const start = Date.now();
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      timeoutMs: 50,
      fetchImpl: async () => new Response(stalled.stream, { status: 201 }),
    });
    const elapsed = Date.now() - start;
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });
    assert.equal(stalled.wasCancelled(), true);
    assert.ok(elapsed < 2_000, `expected bounded abort, took ${elapsed}ms`);
  }

  {
    // 15c. Timeout fires during stalled .text() fallback
    const fakeRes = {
      status: 201,
      body: null,
      text: () => new Promise<string>(() => {}),
    } as unknown as Response;
    const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      timeoutMs: 50,
      fetchImpl: async () => fakeRes,
    });
    assert.deepEqual(out, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: null,
    });
  }

  {
    // 15d. Direct readBrevoMessageId with pre-aborted signal cancels body immediately
    const stalled = makeStalledStream();
    const controller = new AbortController();
    controller.abort();
    const msgId = await readBrevoMessageId(
      new Response(stalled.stream, { status: 201 }),
      controller.signal
    );
    assert.equal(msgId, null);
    assert.equal(stalled.wasCancelled(), true);
  }

  {
    // 15e. timeoutMs clamping (50..30_000) and deterministic finally clearTimeout
    const recordedDelays: number[] = [];
    let activeTimers = 0;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const trackedHandles = new Set<unknown>();
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      recordedDelays.push(typeof delay === 'number' ? delay : -1);
      const handle = origSetTimeout(fn, delay, ...args);
      trackedHandles.add(handle);
      activeTimers += 1;
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (trackedHandles.delete(handle)) {
        activeTimers -= 1;
      }
      origClearTimeout(handle);
    }) as typeof clearTimeout;

    try {
      const cases: Array<[unknown, number]> = [
        [1, BREVO_MIN_TIMEOUT_MS],
        [10, BREVO_MIN_TIMEOUT_MS],
        [50, 50],
        [1234.9, 1234],
        [30_000, BREVO_MAX_TIMEOUT_MS],
        [120_000, BREVO_MAX_TIMEOUT_MS],
        [0, BREVO_DEFAULT_TIMEOUT_MS],
        [-5, BREVO_DEFAULT_TIMEOUT_MS],
        [Number.NaN, BREVO_DEFAULT_TIMEOUT_MS],
        [Number.POSITIVE_INFINITY, BREVO_DEFAULT_TIMEOUT_MS],
        [undefined, BREVO_DEFAULT_TIMEOUT_MS],
        ['500', BREVO_DEFAULT_TIMEOUT_MS],
      ];

      for (const [rawTimeout, expectedDelay] of cases) {
        recordedDelays.length = 0;
        const res = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
          timeoutMs: rawTimeout as number,
          fetchImpl: async () =>
            new Response('{"messageId":"<ok>"}', { status: 201 }),
        });
        assert.equal(res.status, 'sent');
        assert.deepEqual(recordedDelays, [expectedDelay]);
        assert.equal(activeTimers, 0);
      }

      // Also verify clearTimeout runs when fetchImpl throws
      recordedDelays.length = 0;
      const errOut = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
        timeoutMs: 250,
        fetchImpl: async () => {
          throw new Error('boom');
        },
      });
      assert.equal(errOut.status, 'unknown');
      assert.deepEqual(recordedDelays, [250]);
      assert.equal(activeTimers, 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  }

  // 16. options?.endpointUrl validation
  {
    let capturedUrl = '';
    const customEndpoint = 'https://relay.example.test/v3/smtp/email';
    const okOut = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
      endpointUrl: customEndpoint,
      fetchImpl: async (url) => {
        capturedUrl = String(url);
        return new Response('{"messageId":"<custom-ep>"}', { status: 201 });
      },
    });
    assert.equal(capturedUrl, customEndpoint);
    assert.deepEqual(okOut, {
      status: 'sent',
      httpStatus: 201,
      providerMessageId: '<custom-ep>',
    });

    const badEndpoints: unknown[] = [
      '',
      null,
      123,
      {},
      'http://api.brevo.com/v3/smtp/email',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://',
      'https:///v3/smtp/email',
      'https:api.brevo.com/v3/smtp/email',
      'https://user:pass@api.brevo.com/v3/smtp/email',
      'https://user@api.brevo.com/v3/smtp/email',
      'https://:pass@api.brevo.com/v3/smtp/email',
      'https://@api.brevo.com/v3/smtp/email',
      'https://:@api.brevo.com/v3/smtp/email',
      ' https://api.brevo.com/v3/smtp/email',
      'https://api.brevo.com/v3/smtp/email ',
      'https://api.brevo.com/v3/smtp /email',
      'https://api.brevo.com/v3/smtp/email\t',
      'https://api.brevo.com/v3/smtp/email\u00A0',
      'https://api.brevo.com/v3/smtp/email\r\n',
      'https://api.brevo.com/v3/smtp/email\u0000',
      'https://api.brevo.com/v3/smtp/email\u001F',
      'https://api.brevo.com/v3/smtp/email\uD800',
      'https://api.brevo.com/v3/smtp/email\uDC00',
      'https://evil.com\\@api.brevo.com/v3/smtp/email',
    ];

    for (const badEndpoint of badEndpoints) {
      let fetchCalled = false;
      const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
        endpointUrl: badEndpoint as string,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response('{}', { status: 201 });
        },
      });
      assert.equal(fetchCalled, false, `endpoint=${String(badEndpoint)}`);
      assert.deepEqual(out, {
        status: 'failed',
        errorCode: 'INVALID_ENDPOINT',
      });
    }
  }

  // 17. Hostile input & options guards (non-objects, throwing getters, write-only accessors, prototype chain)
  {
    const { proxy: revokedInput, revoke } = Proxy.revocable({}, {});
    revoke();

    for (const badInput of [
      null,
      undefined,
      'str',
      42,
      [],
      new Date(),
      revokedInput,
      JSON.parse('{"__proto__":{}}'),
    ]) {
      let fetchCalled = false;
      const out = await sendBrevoOnboardingEmail(badInput as BrevoSendInput, {
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response('{}', { status: 201 });
        },
      });
      assert.equal(fetchCalled, false);
      assert.deepEqual(out, { status: 'failed', errorCode: 'INVALID_CONFIG' });
    }

    // Throwing getters & write-only accessors on every input field
    const inputFields: Array<[keyof BrevoSendInput, string]> = [
      ['apiKey', 'INVALID_CONFIG'],
      ['from', 'INVALID_CONFIG'],
      ['replyTo', 'INVALID_CONFIG'],
      ['toEmail', 'INVALID_RECIPIENT'],
      ['toName', 'INVALID_RECIPIENT'],
      ['subject', 'INVALID_CONTENT'],
      ['htmlContent', 'INVALID_CONTENT'],
      ['textContent', 'INVALID_CONTENT'],
      ['unsubscribeUrl', 'INVALID_UNSUBSCRIBE_URL'],
      ['locale', 'INVALID_CONFIG'],
    ];
    for (const [field, expectedCode] of inputFields) {
      const throwingInput = { ...SAMPLE_INPUT };
      Object.defineProperty(throwingInput, field, {
        get() {
          throw new Error(`${field} boom`);
        },
        enumerable: true,
        configurable: true,
      });
      const writeOnlyInput = { ...SAMPLE_INPUT };
      Object.defineProperty(writeOnlyInput, field, {
        set(_v: unknown) {},
        enumerable: true,
        configurable: true,
      });

      for (const hostile of [throwingInput, writeOnlyInput]) {
        let fetchCalled = false;
        const out = await sendBrevoOnboardingEmail(hostile, {
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response('{}', { status: 201 });
          },
        });
        assert.equal(fetchCalled, false, `field=${field}`);
        assert.deepEqual(out, { status: 'failed', errorCode: expectedCode });
      }
    }

    // Prototype-chain isolation on input
    const protoOnlyInput = Object.create(SAMPLE_INPUT) as BrevoSendInput;
    const protoInputOut = await sendBrevoOnboardingEmail(protoOnlyInput, {
      fetchImpl: async () => new Response('{}', { status: 201 }),
    });
    assert.deepEqual(protoInputOut, {
      status: 'failed',
      errorCode: 'INVALID_CONFIG',
    });

    // Non-object / hostile options
    const { proxy: revokedOpts, revoke: revokeOpts } = Proxy.revocable({}, {});
    revokeOpts();
    for (const badOpts of [
      null,
      'opts',
      123,
      [],
      new Date(),
      revokedOpts,
      JSON.parse('{"__proto__":{}}'),
    ]) {
      const out = await sendBrevoOnboardingEmail(
        SAMPLE_INPUT,
        badOpts as BrevoSendOptions
      );
      assert.deepEqual(out, { status: 'failed', errorCode: 'INVALID_CONFIG' });
    }

    // Throwing / write-only options fields
    for (const [field, expectedCode] of [
      ['endpointUrl', 'INVALID_ENDPOINT'],
      ['timeoutMs', 'INVALID_CONFIG'],
      ['fetchImpl', 'INVALID_CONFIG'],
    ] as const) {
      const throwingOpts: Record<string, unknown> = {
        fetchImpl: async () => new Response('{}', { status: 201 }),
      };
      Object.defineProperty(throwingOpts, field, {
        get() {
          throw new Error(`${field} boom`);
        },
        enumerable: true,
        configurable: true,
      });
      const writeOnlyOpts: Record<string, unknown> = {
        fetchImpl: async () => new Response('{}', { status: 201 }),
      };
      Object.defineProperty(writeOnlyOpts, field, {
        set(_v: unknown) {},
        enumerable: true,
        configurable: true,
      });

      assert.deepEqual(
        await sendBrevoOnboardingEmail(
          SAMPLE_INPUT,
          throwingOpts as BrevoSendOptions
        ),
        { status: 'failed', errorCode: expectedCode }
      );
      assert.deepEqual(
        await sendBrevoOnboardingEmail(
          SAMPLE_INPUT,
          writeOnlyOpts as BrevoSendOptions
        ),
        { status: 'failed', errorCode: expectedCode }
      );
    }

    // Non-function fetchImpl
    assert.deepEqual(
      await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
        fetchImpl: 'not-a-fn' as unknown as typeof fetch,
      }),
      { status: 'failed', errorCode: 'INVALID_CONFIG' }
    );

    // Prototype-chain isolation on options: inherited endpointUrl is ignored
    let capturedUrl = '';
    const protoOpts = Object.create({
      endpointUrl: 'https://evil.example/v3',
    }) as BrevoSendOptions;
    protoOpts.fetchImpl = async (url) => {
      capturedUrl = String(url);
      return new Response('{"messageId":"<proto-isolated>"}', { status: 201 });
    };
    const protoOptsOut = await sendBrevoOnboardingEmail(
      SAMPLE_INPUT,
      protoOpts
    );
    assert.equal(capturedUrl, BREVO_SMTP_EMAIL_URL);
    assert.equal(protoOptsOut.status, 'sent');
  }

  // 18. classifyNetworkException guards
  {
    const { proxy: revokedErr, revoke: revokeErr } = Proxy.revocable({}, {});
    revokeErr();

    // Real DOMException AbortError / TimeoutError still classified as TIMEOUT
    assert.deepEqual(
      classifyNetworkException(new DOMException('aborted', 'AbortError')),
      { status: 'unknown', errorCode: 'TIMEOUT' }
    );
    assert.deepEqual(
      classifyNetworkException(new DOMException('timed out', 'TimeoutError')),
      { status: 'unknown', errorCode: 'TIMEOUT' }
    );

    // Forged Object.create(DOMException.prototype) fails closed
    assert.deepEqual(
      classifyNetworkException(Object.create(DOMException.prototype)),
      { status: 'unknown', errorCode: 'NETWORK_AMBIGUOUS' }
    );

    // Non-objects, arrays, revoked proxy, own __proto__, circular cause
    const circular: Record<string, unknown> = {};
    circular.cause = circular;
    for (const badErr of [
      null,
      undefined,
      'ENOTFOUND',
      42,
      ['ENOTFOUND'],
      () => {},
      revokedErr,
      JSON.parse('{"__proto__":{},"code":"ENOTFOUND"}'),
      circular,
      { code: 'ENOTFOUND\u0000' },
      { code: 'ENOTFOUND\uD800' },
    ]) {
      assert.deepEqual(classifyNetworkException(badErr), {
        status: 'unknown',
        errorCode: 'NETWORK_AMBIGUOUS',
      });
    }

    // Prototype-chain reads blocked on name, code, and cause
    assert.deepEqual(
      classifyNetworkException(Object.create({ code: 'ENOTFOUND' })),
      { status: 'unknown', errorCode: 'NETWORK_AMBIGUOUS' }
    );
    assert.deepEqual(
      classifyNetworkException(Object.create({ name: 'TimeoutError' })),
      { status: 'unknown', errorCode: 'NETWORK_AMBIGUOUS' }
    );
    assert.deepEqual(
      classifyNetworkException(Object.create({ cause: { code: 'ENOTFOUND' } })),
      { status: 'unknown', errorCode: 'NETWORK_AMBIGUOUS' }
    );

    // Throwing getters & write-only accessors on name, code, cause fail closed even with valid cause
    for (const field of ['name', 'code', 'cause'] as const) {
      const throwingErr: Record<string, unknown> = {
        cause: { code: 'ENOTFOUND' },
      };
      Object.defineProperty(throwingErr, field, {
        get() {
          throw new Error(`${field} boom`);
        },
        enumerable: true,
        configurable: true,
      });
      const writeOnlyErr: Record<string, unknown> = {
        cause: { code: 'ENOTFOUND' },
      };
      Object.defineProperty(writeOnlyErr, field, {
        set(_v: unknown) {},
        enumerable: true,
        configurable: true,
      });

      assert.deepEqual(classifyNetworkException(throwingErr), {
        status: 'unknown',
        errorCode: 'NETWORK_AMBIGUOUS',
      });
      assert.deepEqual(classifyNetworkException(writeOnlyErr), {
        status: 'unknown',
        errorCode: 'NETWORK_AMBIGUOUS',
      });

      // Also verify via sendBrevoOnboardingEmail throw path
      const out = await sendBrevoOnboardingEmail(SAMPLE_INPUT, {
        fetchImpl: async () => {
          throw throwingErr;
        },
      });
      assert.deepEqual(out, {
        status: 'unknown',
        errorCode: 'NETWORK_AMBIGUOUS',
      });
    }
  }

  console.warn('✅ brevo-client-wave154.test.ts passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
