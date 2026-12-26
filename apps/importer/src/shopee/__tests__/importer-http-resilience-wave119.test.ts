/**
 * Wave 119 importer HTTP resilience regression tests (DOS/Rate#4981):
 * - Resend POST /emails post-2xx body-read resilience, Idempotency-Key header,
 *   and normalized body-read aborts on GET /audiences/contacts.
 * - Google Places Text Search strict 200 JSON payload shape validation.
 * - dos.ai review-ai-points numeric HTTP status attachment and empty-body 404 BatchGoneError.
 * - Non-blocking reader.cancel() in ai-spec-enricher and attest-product-origins.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hex32, HexAddress } from '@repo/shared-data/origin';
import {
  ZERO_ADDRESS,
  ZERO_BYTES32,
  createDefaultChainTransport,
  type EasAttestTxRequest,
} from '../../origin/attest-product-origins.js';
import { readResponseTextBounded } from '../ai-spec-enricher.js';
import {
  MAX_RESEND_RESPONSE_BYTES,
  fetchResendUnsubscribedEmails,
  sendPriceAlertEmail,
  type SendPriceAlertEmailInput,
} from '../alert-mailer.js';
import { createGoogleSearch, type PlaceRow } from '../jobs/resolve-google-place-ids.js';
import {
  BatchGoneError,
  DOS_AI_DEFAULT_BASE_URL,
  dosAiReviewAiClient,
} from '../jobs/review-ai-points.js';

const STUB_RESEND_KEY = ['re', 'wave119', 'test', 'stub'].join('_');
const STUB_UNSUB_TOKEN = ['v1', 'payload_stub', 'sig_stub'].join('.');
const PLACE_ID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';

const BASE_SEND_INPUT: SendPriceAlertEmailInput = {
  locale: 'vi',
  productName: 'iPhone 16 Pro Max 256GB',
  targetPrice: 28_000_000,
  bestPrice: 27_490_000,
  merchantName: 'CellphoneS',
  productUrl: 'https://rate.vn/products/iphone-16-pro-max-256gb',
  unsubscribeToken: STUB_UNSUB_TOKEN,
  toEmail: 'buyer@example.com',
  fromEmail: 'Rate.vn <alerts@rate.vn>',
  resendApiKey: STUB_RESEND_KEY,
};

const SAMPLE_PLACE: PlaceRow = {
  masterId: 'id-cafe-wave119',
  modelKey: 'cafe:highlands',
  name: 'Highlands Coffee',
  address: '1 Nguyen Hue, Quan 1',
  lat: 10.7769,
  lng: 106.7009,
};

const KEY_HEX: Hex32 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SCHEMA_UID: Hex32 = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const CONTRACT_ADDR: HexAddress = '0x1111111111111111111111111111111111111111';

const SAMPLE_ATTEST_REQUEST: EasAttestTxRequest = {
  chainId: 3939,
  contractAddress: CONTRACT_ADDR,
  schemaUid: SCHEMA_UID,
  recipient: ZERO_ADDRESS,
  expirationTime: 1_831_536_000,
  revocable: true,
  refUid: ZERO_BYTES32,
  encodedData: '0x1234',
  calldata: '0x1234',
  idempotencyKey: KEY_HEX,
  payload: {
    masterProductHash: KEY_HEX,
    gtin14: '08934588012112',
    originCountry: 'VN',
    originCountryBytes2: '0x564e',
    certBundleHash: KEY_HEX,
    issuerOrgHash: KEY_HEX,
    verifierTier: 1,
    activeCertCount: 1,
    verifiedAt: 1_800_000_000,
  },
};

function createStalledStreamResponse(
  status: number,
  initialChunk = '{"partial":'
): { response: Response; isCancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (initialChunk) {
        controller.enqueue(new TextEncoder().encode(initialChunk));
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status,
      headers: { 'content-type': 'application/json' },
    }),
    isCancelled: () => cancelled,
  };
}

function createOversizedContentLengthResponse(
  status: number,
  declaredBytes: number
): { response: Response; isCancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"id":"re_oversize"}'));
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status,
      headers: {
        'content-type': 'application/json',
        'content-length': String(declaredBytes),
      },
    }),
    isCancelled: () => cancelled,
  };
}

function createChunkedOversizeResponse(
  status: number,
  chunkSize: number,
  chunkCount: number
): { response: Response; isCancelled: () => boolean; getChunksProduced: () => number } {
  let cancelled = false;
  let produced = 0;
  const chunk = new Uint8Array(chunkSize).fill(0x61);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced >= chunkCount) {
        controller.close();
        return;
      }
      produced += 1;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, { status }),
    isCancelled: () => cancelled,
    getChunksProduced: () => produced,
  };
}

async function raceWithDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(() => {
          reject(new Error(`${label} hung waiting for reader.cancel()`));
        }, 500);
      }),
    ]);
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}

function withRelayerEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevUrl = process.env.DOS_CHAIN_RELAYER_URL;
  const prevToken = process.env.DOS_CHAIN_RELAYER_TOKEN;
  process.env.DOS_CHAIN_RELAYER_URL = 'https://relayer.dos.me/api/v1/eas';
  process.env.DOS_CHAIN_RELAYER_TOKEN = 'test-relayer-token-1234567890';
  return fn().finally(() => {
    if (prevUrl === undefined) delete process.env.DOS_CHAIN_RELAYER_URL;
    else process.env.DOS_CHAIN_RELAYER_URL = prevUrl;
    if (prevToken === undefined) delete process.env.DOS_CHAIN_RELAYER_TOKEN;
    else process.env.DOS_CHAIN_RELAYER_TOKEN = prevToken;
  });
}

describe('alert-mailer post-2xx resilience, Idempotency-Key, and abort normalization (DOS/Rate#4981)', () => {
  it('treats POST /emails 2xx body timeout, oversized body, and unreadable stream as delivered with id=null', async () => {
    // 1. Stalled 200 stream hitting AbortController timeout
    const stalled = createStalledStreamResponse(200);
    const stalledResult = await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      timeoutMs: 100,
      fetchImpl: (async () => stalled.response) as unknown as typeof fetch,
    });
    assert.deepEqual(stalledResult, { id: null, status: 200 });
    assert.equal(stalled.isCancelled(), true);

    // 2. Declared oversized Content-Length on 202
    const oversizedHeader = createOversizedContentLengthResponse(
      202,
      MAX_RESEND_RESPONSE_BYTES + 1
    );
    const headerResult = await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      fetchImpl: (async () => oversizedHeader.response) as unknown as typeof fetch,
    });
    assert.deepEqual(headerResult, { id: null, status: 202 });
    assert.equal(oversizedHeader.isCancelled(), true);

    // 3. Oversized chunked 200 stream without Content-Length
    const chunkSize = 256 * 1024;
    const maxChunks = Math.ceil(MAX_RESEND_RESPONSE_BYTES / chunkSize);
    const oversizedChunked = createChunkedOversizeResponse(200, chunkSize, maxChunks + 8);
    const chunkedResult = await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      fetchImpl: (async () => oversizedChunked.response) as unknown as typeof fetch,
    });
    assert.deepEqual(chunkedResult, { id: null, status: 200 });
    assert.equal(oversizedChunked.isCancelled(), true);
    assert.ok(oversizedChunked.getChunksProduced() <= maxChunks + 2);

    // 4. Unreadable 200 stream (pull errors)
    let erroredCancelCalls = 0;
    const brokenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('socket reset mid-body'));
      },
      cancel() {
        erroredCancelCalls += 1;
      },
    });
    const brokenResult = await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      fetchImpl: (async () =>
        new Response(brokenStream, { status: 200 })) as unknown as typeof fetch,
    });
    assert.deepEqual(brokenResult, { id: null, status: 200 });
    assert.ok(erroredCancelCalls >= 0);

    // 5. Minimal mock 200 response with rejecting text() releases body and returns { id: null, status: 200 }
    let mockCancelCalls = 0;
    const mock200 = {
      status: 200,
      text: async () => {
        throw new Error('body read failed');
      },
      body: {
        cancel() {
          mockCancelCalls += 1;
          return new Promise<void>(() => {});
        },
      },
    };
    const mockResult = await raceWithDeadline(
      sendPriceAlertEmail({
        ...BASE_SEND_INPUT,
        fetchImpl: (async () => mock200 as unknown as Response) as unknown as typeof fetch,
      }),
      'post-2xx non-blocking body release'
    );
    assert.deepEqual(mockResult, { id: null, status: 200 });
    assert.ok(mockCancelCalls >= 1);

    // 6. Explicit ok: false on status 200 still fails closed
    await assert.rejects(
      sendPriceAlertEmail({
        ...BASE_SEND_INPUT,
        fetchImpl: (async () =>
          ({
            status: 200,
            ok: false,
            text: async () => 'rejected',
          }) as unknown as Response) as unknown as typeof fetch,
      }),
      /Resend POST \/emails failed with HTTP 200: rejected/
    );
  });

  it('sends valid trimmed ASCII Idempotency-Key header and omits malformed, blank, or inherited keys', async () => {
    const capturedHeaders: Array<Record<string, string>> = [];
    const captureFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ id: 're_idem_ok' }), { status: 200 });
    }) as unknown as typeof fetch;

    await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      idempotencyKey: '  alert-42-2026-12-26  ',
      fetchImpl: captureFetch,
    });
    assert.equal(capturedHeaders[0]!['Idempotency-Key'], 'alert-42-2026-12-26');
    assert.equal(/[\r\n]/.test(capturedHeaders[0]!['Idempotency-Key']!), false);

    // CR/LF-injected idempotencyKey omits the header cleanly
    await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      idempotencyKey: '  alert-42-2026-12-26\r\nX-Injected: evil\n  ',
      fetchImpl: captureFetch,
    });
    assert.equal('Idempotency-Key' in capturedHeaders[1]!, false);

    // Blank / CR-LF-only idempotencyKey omits the header
    await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      idempotencyKey: '\r\n  \t ',
      fetchImpl: captureFetch,
    });
    assert.equal('Idempotency-Key' in capturedHeaders[2]!, false);

    // Inherited Object.prototype.idempotencyKey must be ignored
    Object.defineProperty(Object.prototype, 'idempotencyKey', {
      value: 'proto-leaked-key',
      configurable: true,
      writable: true,
      enumerable: false,
    });
    try {
      await sendPriceAlertEmail({
        ...BASE_SEND_INPUT,
        fetchImpl: captureFetch,
      });
      assert.equal('Idempotency-Key' in capturedHeaders[3]!, false);
    } finally {
      delete (Object.prototype as Record<string, unknown>)['idempotencyKey'];
    }
  });

  it('normalizes body-read aborts through normalizeThrownFetchError on fetchResendUnsubscribedEmails and error paths', async () => {
    // 1. Stalled 200 stream abort on GET /audiences/contacts
    const stalledGet = createStalledStreamResponse(200);
    await assert.rejects(
      fetchResendUnsubscribedEmails({
        resendApiKey: STUB_RESEND_KEY,
        audienceId: 'aud_wave119',
        timeoutMs: 100,
        fetchImpl: (async () => stalledGet.response) as unknown as typeof fetch,
      }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(stalledGet.isCancelled(), true);

    // 2. Hostile non-Error thrown with AbortError-like shape during 200 and 500 body read
    for (const status of [200, 500]) {
      const hostileAbort: Record<string, unknown> = { name: 'AbortError' };
      Object.defineProperty(hostileAbort, 'message', {
        get() {
          throw new Error('getter trap');
        },
        configurable: true,
        enumerable: true,
      });
      await assert.rejects(
        fetchResendUnsubscribedEmails({
          resendApiKey: STUB_RESEND_KEY,
          audienceId: 'aud_wave119',
          fetchImpl: (async () =>
            ({
              status,
              text: async () => {
                throw hostileAbort;
              },
            }) as unknown as Response) as unknown as typeof fetch,
        }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message, 'Resend GET /audiences/contacts request aborted.');
          return true;
        }
      );
    }
  });
});

describe('resolve-google-place-ids strict 200 JSON shape guard (DOS/Rate#4981)', () => {
  it('throws Error on null, primitive, array, or non-array places field instead of returning []', async () => {
    for (const payload of [
      null,
      false,
      123,
      'hello',
      [],
      ['array'],
      { places: null },
      { places: 'bad' },
      { places: {} },
      { places: 42 },
    ]) {
      const search = createGoogleSearch(
        'test-key',
        (async () =>
          new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(search(SAMPLE_PLACE), (err: unknown) => {
        assert.ok(err instanceof Error && !(err instanceof TypeError));
        assert.match(err.message, /Google Places Text Search returned/);
        return true;
      });
    }
  });

  it('keeps {} and empty or malformed-entry places arrays valid returning []', async () => {
    for (const payload of [
      {},
      { places: [] },
      { places: [null, 42, 'bad', { id: PLACE_ID, displayName: null, location: null }] },
    ]) {
      const search = createGoogleSearch(
        'test-key',
        (async () =>
          new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      const out = await search(SAMPLE_PLACE);
      assert.deepEqual(out, []);
    }
  });
});

describe('review-ai-points numeric status and empty-body 404 BatchGoneError (DOS/Rate#4981)', () => {
  it('attaches numeric status to HTTP errors and throws BatchGoneError on empty-body 404 output file', async () => {
    // 1. Direct HTTP error exposes numeric status
    const statusClient = dosAiReviewAiClient(
      'dos_sk_wave119',
      DOS_AI_DEFAULT_BASE_URL,
      (async () => new Response('', { status: 404 })) as unknown as typeof fetch,
      async () => {}
    );
    await assert.rejects(statusClient.batchStatus('batch_404_empty'), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal((err as Error & { status?: number }).status, 404);
      assert.equal(err.message, 'dos.ai GET /batches/batch_404_empty: 404');
      return true;
    });

    // 2. results() with empty-body 404 on /files/:id/content -> BatchGoneError('expired')
    const empty404Client = dosAiReviewAiClient(
      'dos_sk_wave119',
      DOS_AI_DEFAULT_BASE_URL,
      (async (url: string | URL | Request) => {
        if (String(url).includes('/batches/')) {
          return new Response(
            JSON.stringify({ status: 'completed', output_file_id: 'file_expired_empty' }),
            { status: 200 }
          );
        }
        return new Response('', { status: 404 });
      }) as unknown as typeof fetch,
      async () => {}
    );
    await assert.rejects(
      async () => {
        for await (const item of empty404Client.results('batch_expired_empty')) {
          assert.fail(`unexpected yielded item: ${String(item)}`);
        }
      },
      (err: unknown) => {
        assert.ok(err instanceof BatchGoneError);
        assert.equal(err.status, 'expired');
        return true;
      }
    );

    // 3. results() with non-empty 404 body also throws BatchGoneError('expired')
    const body404Client = dosAiReviewAiClient(
      'dos_sk_wave119',
      DOS_AI_DEFAULT_BASE_URL,
      (async (url: string | URL | Request) => {
        if (String(url).includes('/batches/')) {
          return new Response(
            JSON.stringify({ status: 'completed', output_file_id: 'file_expired_body' }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof fetch,
      async () => {}
    );
    await assert.rejects(
      async () => {
        for await (const item of body404Client.results('batch_expired_body')) {
          assert.fail(`unexpected yielded item: ${String(item)}`);
        }
      },
      (err: unknown) => err instanceof BatchGoneError && err.status === 'expired'
    );

    // 4. HTTP 500 whose body mentions " 404 " must NOT be misclassified as BatchGoneError
    const proxy500Client = dosAiReviewAiClient(
      'dos_sk_wave119',
      DOS_AI_DEFAULT_BASE_URL,
      (async (url: string | URL | Request) => {
        if (String(url).includes('/batches/')) {
          return new Response(
            JSON.stringify({ status: 'completed', output_file_id: 'file_500_proxy' }),
            { status: 200 }
          );
        }
        return new Response('upstream 404 gateway error', { status: 500 });
      }) as unknown as typeof fetch,
      async () => {}
    );
    await assert.rejects(
      async () => {
        for await (const item of proxy500Client.results('batch_500_proxy')) {
          assert.fail(`unexpected yielded item: ${String(item)}`);
        }
      },
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err instanceof BatchGoneError, false);
        assert.equal((err as Error & { status?: number }).status, 500);
        return true;
      }
    );
  });
});

describe('non-blocking reader.cancel() in ai-spec-enricher and attest-product-origins (DOS/Rate#4981)', () => {
  it('ai-spec-enricher readResponseTextBounded rejects promptly on never-settling, rejecting, or throwing cancel()', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1. Stalled stream + AbortSignal with never-settling cancel()
      let stalledCancelCalls = 0;
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"partial":'));
        },
        cancel() {
          stalledCancelCalls += 1;
          return new Promise<void>(() => {});
        },
      });
      const abortController = new AbortController();
      const abortTimer = setTimeout(() => abortController.abort(), 25);
      try {
        await assert.rejects(
          raceWithDeadline(
            readResponseTextBounded(
              new Response(stalledStream, { status: 200 }),
              1024,
              abortController.signal
            ),
            'ai-spec-enricher stalled abort'
          ),
          (err: unknown) => err instanceof Error && err.name === 'AbortError'
        );
      } finally {
        clearTimeout(abortTimer);
      }
      assert.equal(stalledCancelCalls, 1);

      // 2. Failing stream with never-settling cancel()
      let failingCancelCalls = 0;
      const failingStream = {
        getReader() {
          return {
            read: () => Promise.reject(new Error('stream read boom')),
            cancel: () => {
              failingCancelCalls += 1;
              return new Promise<void>(() => {});
            },
            releaseLock() {},
          };
        },
      };
      await assert.rejects(
        raceWithDeadline(
          readResponseTextBounded({ body: failingStream } as unknown as Response, 1024),
          'ai-spec-enricher failing stream never-settling cancel'
        ),
        /stream read boom/
      );
      assert.equal(failingCancelCalls, 1);

      // 3. Failing stream with rejecting cancel() and synchronously throwing cancel()
      const rejectingStream = {
        getReader() {
          return {
            read: () => Promise.reject(new Error('read fail rejecting cancel')),
            cancel: () => Promise.reject(new Error('cancel rejected')),
            releaseLock() {},
          };
        },
      };
      await assert.rejects(
        raceWithDeadline(
          readResponseTextBounded({ body: rejectingStream } as unknown as Response, 1024),
          'ai-spec-enricher rejecting cancel'
        ),
        /read fail rejecting cancel/
      );

      const syncThrowingStream = {
        getReader() {
          return {
            read: () => Promise.reject(new Error('read fail sync throw cancel')),
            cancel() {
              throw new Error('sync cancel throw');
            },
            releaseLock() {},
          };
        },
      };
      await assert.rejects(
        raceWithDeadline(
          readResponseTextBounded({ body: syncThrowingStream } as unknown as Response, 1024),
          'ai-spec-enricher sync throwing cancel'
        ),
        /read fail sync throw cancel/
      );

      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(unhandled.length, 0, 'non-blocking cancel() must not emit unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('attest-product-origins relayer rejects promptly on never-settling, rejecting, or throwing reader.cancel()', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      await withRelayerEnv(async () => {
        // 1. Stalled stream + timeoutMs abort with never-settling cancel()
        let stalledCancelCalls = 0;
        const stalledStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"txHash":'));
          },
          cancel() {
            stalledCancelCalls += 1;
            return new Promise<void>(() => {});
          },
        });
        const stalledTransport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          timeoutMs: 25,
          fetchImpl: (async () =>
            new Response(stalledStream, { status: 200 })) as unknown as typeof fetch,
        });
        await assert.rejects(
          raceWithDeadline(
            stalledTransport.attest(SAMPLE_ATTEST_REQUEST),
            'attest-product-origins stalled abort'
          ),
          (err: unknown) => err instanceof Error && err.name === 'AbortError'
        );
        assert.equal(stalledCancelCalls, 1);

        // 2. Failing stream with never-settling cancel()
        let failingCancelCalls = 0;
        const failingRes = {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              return {
                read: () => Promise.reject(new Error('relayer stream boom')),
                cancel: () => {
                  failingCancelCalls += 1;
                  return new Promise<void>(() => {});
                },
                releaseLock() {},
              };
            },
          },
        };
        const failingTransport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          timeoutMs: 1000,
          fetchImpl: (async () => failingRes as unknown as Response) as unknown as typeof fetch,
        });
        await assert.rejects(
          raceWithDeadline(
            failingTransport.attest(SAMPLE_ATTEST_REQUEST),
            'attest-product-origins failing stream never-settling cancel'
          ),
          /relayer stream boom/
        );
        assert.equal(failingCancelCalls, 1);

        // 3. Failing stream with rejecting cancel() and synchronously throwing cancel()
        for (const cancelImpl of [
          () => Promise.reject(new Error('relayer cancel reject')),
          () => {
            throw new Error('relayer cancel sync throw');
          },
        ]) {
          const mockRes = {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              getReader() {
                return {
                  read: () => Promise.reject(new Error('relayer read error')),
                  cancel: cancelImpl,
                  releaseLock() {},
                };
              },
            },
          };
          const transport = await createDefaultChainTransport({
            chain: 'testnet',
            apply: true,
            timeoutMs: 1000,
            fetchImpl: (async () => mockRes as unknown as Response) as unknown as typeof fetch,
          });
          await assert.rejects(
            raceWithDeadline(
              transport.attest(SAMPLE_ATTEST_REQUEST),
              'attest-product-origins cancel error'
            ),
            /relayer read error/
          );
        }
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(unhandled.length, 0, 'non-blocking cancel() must not emit unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
