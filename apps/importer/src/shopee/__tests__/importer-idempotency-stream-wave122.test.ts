/**
 * Wave 122 regression tests (DOS/Rate#5028):
 * - Strict ASCII Resend Idempotency-Key sanitization preventing Undici ByteString TypeError.
 * - Cancel-before-releaseLock ordering, Promise.resolve(reader.read()) wrapping, malformed step
 *   guards, and non-blocking cancel() in ai-spec-enricher and attest-product-origins.
 * - UTF-8 serialized maxBytes bounds on fallback response.json() branches.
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
import {
  ResponseSizeLimitError,
  readResponseJsonBounded,
  readResponseTextBounded,
} from '../ai-spec-enricher.js';
import {
  sanitizeResendIdempotencyKey,
  sendPriceAlertEmail,
  type SendPriceAlertEmailInput,
} from '../alert-mailer.js';

const STUB_RESEND_KEY = ['re', 'wave122', 'test', 'stub'].join('_');
const STUB_UNSUB_TOKEN = ['v1', 'payload_wave122', 'sig_wave122'].join('.');

const BASE_SEND_INPUT: SendPriceAlertEmailInput = {
  locale: 'vi',
  productName: 'iPhone 17 Pro 256GB',
  targetPrice: 28_000_000,
  bestPrice: 27_490_000,
  merchantName: 'CellphoneS',
  productUrl: 'https://rate.vn/products/iphone-17-pro-256gb',
  unsubscribeToken: STUB_UNSUB_TOKEN,
  toEmail: 'buyer@example.com',
  fromEmail: 'Rate.vn <alerts@rate.vn>',
  resendApiKey: STUB_RESEND_KEY,
};

const KEY_HEX: Hex32 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SCHEMA_UID: Hex32 = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ATTEST_UID: Hex32 = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const TX_HASH: Hex32 = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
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

async function raceWithDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} hung waiting for reader.cancel()`));
        }, 500);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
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

describe('alert-mailer Resend Idempotency-Key hardening and shared body cleanup (DOS/Rate#5028)', () => {
  it('sanitizeResendIdempotencyKey accepts valid printable ASCII keys up to 128 chars and rejects malformed/non-ASCII inputs', () => {
    assert.equal(sanitizeResendIdempotencyKey('a'), 'a');
    assert.equal(sanitizeResendIdempotencyKey('k'.repeat(128)), 'k'.repeat(128));
    assert.equal(
      sanitizeResendIdempotencyKey('  price-alert/11111111-2222-4333-8444-555555555555/initial  '),
      'price-alert/11111111-2222-4333-8444-555555555555/initial'
    );
    assert.equal(
      sanitizeResendIdempotencyKey('\t!#$%&()*+,-./09:;<=>?@AZ[]^_`az{|}~\t'),
      '!#$%&()*+,-./09:;<=>?@AZ[]^_`az{|}~'
    );

    const invalidInputs: unknown[] = [
      '',
      '   ',
      '\t  \t',
      'k'.repeat(129),
      'k'.repeat(1000),
      'alert 42',
      'alert\t42',
      'alert-42\r\nX-Injected: evil',
      'alert-42\r\n',
      '\nalert-42',
      'alert\u0000key',
      'alert\u001Fkey',
      'alert\u007Fkey',
      'cảnh-báo-giá-1',
      'key-phở-hòa',
      'key-\u00E9',
      'key-\u0100',
      'key-emoji-\u{1F680}',
      '\u00A0valid-key\u00A0',
      '\u3000valid-key',
      '\uFEFFvalid-key',
      'lone-surrogate-\uD800',
      null,
      undefined,
      123,
      true,
      {},
      [],
      {
        toString() {
          throw new Error('toString trap');
        },
      },
    ];
    for (const raw of invalidInputs) {
      assert.equal(
        sanitizeResendIdempotencyKey(raw),
        '',
        `expected empty string for invalid key: ${String(typeof raw === 'object' ? typeof raw : raw)}`
      );
    }
  });

  it('sendPriceAlertEmail never triggers WHATWG Headers ByteString TypeError on Vietnamese/Unicode/control/>128-char keys', async () => {
    const observedHeaderValues: Array<string | null> = [];
    const strictHeadersFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      // Real WHATWG Headers throws TypeError on >0xFF ByteString values or CR/LF.
      const headers = new Headers(init?.headers);
      observedHeaderValues.push(headers.get('Idempotency-Key'));
      return new Response(JSON.stringify({ id: 're_wave122_ok' }), { status: 200 });
    }) as unknown as typeof fetch;

    const validKey = 'price-alert/11111111-2222-4333-8444-555555555555/1763294400000';
    const okRes = await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      idempotencyKey: `  ${validKey}  `,
      fetchImpl: strictHeadersFetch,
    });
    assert.deepEqual(okRes, { id: 're_wave122_ok', status: 200 });
    assert.equal(observedHeaderValues[0], validKey);

    for (const badKey of [
      'cảnh-báo-giá-iPhone-17',
      'key-with-\u0100-char',
      'key with spaces',
      'key\r\nX-Injected: 1',
      'key\u0000nul',
      'x'.repeat(129),
    ]) {
      const res = await sendPriceAlertEmail({
        ...BASE_SEND_INPUT,
        idempotencyKey: badKey,
        fetchImpl: strictHeadersFetch,
      });
      assert.deepEqual(res, { id: 're_wave122_ok', status: 200 });
      assert.equal(
        observedHeaderValues[observedHeaderValues.length - 1],
        null,
        `expected Idempotency-Key to be omitted for ${badKey}`
      );
    }
  });

  it('uses shared releaseBoundedResponseBody without redundantly cancelling already-used bodies', async () => {
    let cancelCallsWhenUsed = 0;
    await assert.rejects(
      sendPriceAlertEmail({
        ...BASE_SEND_INPUT,
        fetchImpl: (async () =>
          ({
            status: 'invalid',
            bodyUsed: true,
            body: {
              cancel() {
                cancelCallsWhenUsed += 1;
              },
            },
          }) as unknown as Response) as unknown as typeof fetch,
      }),
      /invalid status code/
    );
    assert.equal(cancelCallsWhenUsed, 0);
  });
});

describe('ai-spec-enricher stream reader cancel-before-releaseLock and fallback json() bounds (DOS/Rate#5028)', () => {
  it('invokes reader.cancel() BEFORE reader.releaseLock() on exceededLimit, truncated, malformed step, abort, and read errors', async () => {
    const encoder = new TextEncoder();

    // 1. exceededLimit
    {
      const events: string[] = [];
      let readCount = 0;
      const mockResponse = {
        body: {
          getReader() {
            return {
              read() {
                readCount += 1;
                return Promise.resolve({ done: false, value: encoder.encode('a'.repeat(100)) });
              },
              cancel() {
                events.push('reader.cancel');
                return Promise.resolve();
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
          },
        },
      } as unknown as Response;

      await assert.rejects(readResponseTextBounded(mockResponse, 150), ResponseSizeLimitError);
      assert.equal(readCount, 2);
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
    }

    // 2. truncated (truncateOnLimit: true)
    {
      const events: string[] = [];
      const mockResponse = {
        body: {
          getReader() {
            return {
              read() {
                return Promise.resolve({ done: false, value: encoder.encode('b'.repeat(100)) });
              },
              cancel() {
                events.push('reader.cancel');
                return Promise.resolve();
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
          },
        },
      } as unknown as Response;

      const text = await readResponseTextBounded(mockResponse, 150, undefined, {
        truncateOnLimit: true,
      });
      assert.equal(text, 'b'.repeat(150));
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
    }

    // 3. malformed / non-object step values (including synchronous non-Promise read() return)
    for (const badStep of [null, undefined, 'bad', 42, []]) {
      const events: string[] = [];
      const mockResponse = {
        body: {
          getReader() {
            return {
              read() {
                // Intentionally return non-Promise value to verify Promise.resolve() wrapping
                return badStep;
              },
              cancel() {
                events.push('reader.cancel');
                return Promise.resolve();
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
          },
        },
      } as unknown as Response;

      await assert.rejects(readResponseTextBounded(mockResponse, 1024), /malformed step/);
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
    }

    // 4. readResponseJsonBounded on malformed step fails with descriptive Error, not TypeError
    {
      const events: string[] = [];
      const mockResponse = {
        body: {
          getReader() {
            return {
              read() {
                return null;
              },
              cancel() {
                events.push('reader.cancel');
                return Promise.resolve();
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
        },
      } as unknown as Response;

      await assert.rejects(
        readResponseJsonBounded(mockResponse, 1024),
        (err: unknown) =>
          err instanceof Error && !(err instanceof TypeError) && /malformed step/.test(err.message)
      );
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
    }

    // 5. sync non-Promise valid chunks work cleanly via Promise.resolve(reader.read())
    {
      const events: string[] = [];
      let idx = 0;
      const steps = [
        { done: false, value: encoder.encode('{"ok":') },
        { done: false, value: encoder.encode('true}') },
        { done: true, value: undefined },
      ];
      const mockResponse = {
        body: {
          getReader() {
            return {
              read() {
                return steps[idx++];
              },
              cancel() {
                events.push('reader.cancel');
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
        },
      } as unknown as Response;

      const parsed = await readResponseJsonBounded(mockResponse, 1024);
      assert.deepEqual(parsed, { ok: true });
      assert.deepEqual(events, ['reader.releaseLock']);
    }

    // 6. AbortSignal abort and synchronous reader.read() throw
    {
      const abortEvents: string[] = [];
      const controller = new AbortController();
      const mockAbortResponse = {
        body: {
          getReader() {
            return {
              read() {
                return new Promise(() => {});
              },
              cancel() {
                abortEvents.push('reader.cancel');
                return new Promise<void>(() => {});
              },
              releaseLock() {
                abortEvents.push('reader.releaseLock');
              },
            };
          },
        },
      } as unknown as Response;
      const timer = setTimeout(() => controller.abort(), 20);
      try {
        await assert.rejects(
          raceWithDeadline(
            readResponseTextBounded(mockAbortResponse, 1024, controller.signal),
            'ai-spec-enricher abort ordering'
          ),
          (err: unknown) => err instanceof Error && err.name === 'AbortError'
        );
      } finally {
        clearTimeout(timer);
      }
      assert.deepEqual(abortEvents, ['reader.cancel', 'reader.releaseLock']);

      const syncThrowEvents: string[] = [];
      const mockSyncThrowResponse = {
        body: {
          getReader() {
            return {
              read() {
                throw new Error('sync read failure');
              },
              cancel() {
                syncThrowEvents.push('reader.cancel');
                return Promise.resolve();
              },
              releaseLock() {
                syncThrowEvents.push('reader.releaseLock');
              },
            };
          },
        },
      } as unknown as Response;
      await assert.rejects(
        readResponseTextBounded(mockSyncThrowResponse, 1024),
        /sync read failure/
      );
      assert.deepEqual(syncThrowEvents, ['reader.cancel', 'reader.releaseLock']);
    }
  });

  it('resolves/rejects promptly when reader.cancel() never settles, rejects, or throws on overflow, truncation, or malformed step', async () => {
    const encoder = new TextEncoder();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      for (const cancelImpl of [
        () => new Promise<void>(() => {}),
        () => Promise.reject(new Error('cancel failed async')),
        () => {
          throw new Error('cancel failed sync');
        },
      ]) {
        // exceededLimit
        const overflowRes = {
          body: {
            getReader() {
              return {
                read: () => Promise.resolve({ done: false, value: encoder.encode('x'.repeat(80)) }),
                cancel: cancelImpl,
                releaseLock() {},
              };
            },
          },
        } as unknown as Response;
        await assert.rejects(
          raceWithDeadline(readResponseTextBounded(overflowRes, 100), 'enricher overflow cancel'),
          ResponseSizeLimitError
        );

        // truncated
        const truncRes = {
          body: {
            getReader() {
              return {
                read: () => Promise.resolve({ done: false, value: encoder.encode('y'.repeat(80)) }),
                cancel: cancelImpl,
                releaseLock() {},
              };
            },
          },
        } as unknown as Response;
        const truncatedText = await raceWithDeadline(
          readResponseTextBounded(truncRes, 100, undefined, { truncateOnLimit: true }),
          'enricher truncated cancel'
        );
        assert.equal(truncatedText, 'y'.repeat(100));

        // malformed step
        const malformedRes = {
          body: {
            getReader() {
              return {
                read: () => Promise.resolve(null),
                cancel: cancelImpl,
                releaseLock() {},
              };
            },
          },
        } as unknown as Response;
        await assert.rejects(
          raceWithDeadline(readResponseTextBounded(malformedRes, 100), 'enricher malformed cancel'),
          /malformed step/
        );
      }

      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(unhandled.length, 0, 'must not emit unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('enforces maxBytes UTF-8 serialized size bounds on fallback response.json() branch', async () => {
    // 1. Small valid payload resolves cleanly
    const ok = await readResponseJsonBounded(
      { json: async () => ({ ok: true }) } as unknown as Response,
      64
    );
    assert.deepEqual(ok, { ok: true });

    // 2. Oversized ASCII payload rejects with ResponseSizeLimitError and cancels body
    let asciiCancelled = false;
    await assert.rejects(
      readResponseJsonBounded(
        {
          json: async () => ({ payload: 'a'.repeat(100) }),
          body: {
            cancel() {
              asciiCancelled = true;
            },
          },
        } as unknown as Response,
        64
      ),
      ResponseSizeLimitError
    );
    assert.equal(asciiCancelled, true);

    // 3. Multi-byte UTF-8 Vietnamese payload (char length <= maxBytes, UTF-8 bytes > maxBytes)
    const vnValue = 'phở'.repeat(12); // 36 UTF-16 code units, 60 UTF-8 bytes + JSON wrapper > 64 bytes
    const serializedStr = JSON.stringify({ text: vnValue });
    assert.ok(serializedStr.length < 64, 'precondition: UTF-16 length must be under cap');
    assert.ok(
      Buffer.byteLength(serializedStr, 'utf8') > 64,
      'precondition: UTF-8 bytes exceed cap'
    );
    await assert.rejects(
      readResponseJsonBounded({ json: async () => ({ text: vnValue }) } as unknown as Response, 64),
      ResponseSizeLimitError
    );

    // 4. Declared Content-Length pre-check on json()-only mock skips calling json()
    let jsonCalled = false;
    let headerCancelled = false;
    await assert.rejects(
      readResponseJsonBounded(
        {
          headers: new Headers({ 'content-length': '200' }),
          json: async () => {
            jsonCalled = true;
            return { ok: true };
          },
          body: {
            cancel() {
              headerCancelled = true;
            },
          },
        } as unknown as Response,
        64
      ),
      ResponseSizeLimitError
    );
    assert.equal(jsonCalled, false);
    assert.equal(headerCancelled, true);

    // 5. Circular / unserializable payload throws SyntaxError
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await assert.rejects(
      readResponseJsonBounded({ json: async () => circular } as unknown as Response, 1024),
      SyntaxError
    );
  });
});

describe('attest-product-origins readRelayerJsonBounded stream ordering and fallback json() bounds (DOS/Rate#5028)', () => {
  it('invokes reader.cancel() BEFORE reader.releaseLock() on overflow, malformed step, and non-Promise reads', async () => {
    const encoder = new TextEncoder();

    await withRelayerEnv(async () => {
      // 1. exceededLimit
      {
        const events: string[] = [];
        const mockRes = {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              return {
                read: () =>
                  Promise.resolve({ done: false, value: encoder.encode('x'.repeat(120)) }),
                cancel() {
                  events.push('reader.cancel');
                  return Promise.resolve();
                },
                releaseLock() {
                  events.push('reader.releaseLock');
                },
              };
            },
            cancel() {
              events.push('body.cancel');
            },
          },
        };
        const transport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          maxResponseBytes: 200,
          fetchImpl: (async () => mockRes as unknown as Response) as unknown as typeof fetch,
        });
        await assert.rejects(
          transport.attest(SAMPLE_ATTEST_REQUEST),
          /exceeds maximum allowed size/
        );
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
      }

      // 2. malformed / non-object step (non-Promise return) rejects cleanly with invalid JSON
      for (const badStep of [null, undefined, 'bad', 123, []]) {
        const events: string[] = [];
        const mockRes = {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              return {
                read() {
                  return badStep;
                },
                cancel() {
                  events.push('reader.cancel');
                  return Promise.resolve();
                },
                releaseLock() {
                  events.push('reader.releaseLock');
                },
              };
            },
            cancel() {
              events.push('body.cancel');
            },
          },
        };
        const transport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          fetchImpl: (async () => mockRes as unknown as Response) as unknown as typeof fetch,
        });
        await assert.rejects(
          transport.attest(SAMPLE_ATTEST_REQUEST),
          /malformed chunk step on attest/
        );
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
      }

      // 3. valid non-Promise reader.read() steps succeed without cancelling
      {
        const events: string[] = [];
        let idx = 0;
        const steps = [
          {
            done: false,
            value: encoder.encode(JSON.stringify({ attestationUid: ATTEST_UID, txHash: TX_HASH })),
          },
          { done: true, value: undefined },
        ];
        const mockRes = {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              return {
                read() {
                  return steps[idx++];
                },
                cancel() {
                  events.push('reader.cancel');
                },
                releaseLock() {
                  events.push('reader.releaseLock');
                },
              };
            },
          },
        };
        const transport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          fetchImpl: (async () => mockRes as unknown as Response) as unknown as typeof fetch,
        });
        const receipt = await transport.attest(SAMPLE_ATTEST_REQUEST);
        assert.equal(receipt.attestationUid, ATTEST_UID);
        assert.equal(receipt.txHash, TX_HASH);
        assert.deepEqual(events, ['reader.releaseLock']);
      }
    });
  });

  it('rejects promptly on never-settling, rejecting, or throwing reader.cancel() during relayer overflow or malformed step', async () => {
    const encoder = new TextEncoder();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      await withRelayerEnv(async () => {
        for (const cancelImpl of [
          () => new Promise<void>(() => {}),
          () => Promise.reject(new Error('relayer cancel async reject')),
          () => {
            throw new Error('relayer cancel sync throw');
          },
        ]) {
          // Overflow
          const overflowRes = {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              getReader() {
                return {
                  read: () =>
                    Promise.resolve({ done: false, value: encoder.encode('z'.repeat(120)) }),
                  cancel: cancelImpl,
                  releaseLock() {},
                };
              },
            },
          };
          const overflowTransport = await createDefaultChainTransport({
            chain: 'testnet',
            apply: true,
            maxResponseBytes: 150,
            fetchImpl: (async () => overflowRes as unknown as Response) as unknown as typeof fetch,
          });
          await assert.rejects(
            raceWithDeadline(
              overflowTransport.attest(SAMPLE_ATTEST_REQUEST),
              'relayer overflow non-blocking cancel'
            ),
            /exceeds maximum allowed size/
          );

          // Malformed step
          const malformedRes = {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              getReader() {
                return {
                  read: () => Promise.resolve(null),
                  cancel: cancelImpl,
                  releaseLock() {},
                };
              },
            },
          };
          const malformedTransport = await createDefaultChainTransport({
            chain: 'testnet',
            apply: true,
            fetchImpl: (async () => malformedRes as unknown as Response) as unknown as typeof fetch,
          });
          await assert.rejects(
            raceWithDeadline(
              malformedTransport.attest(SAMPLE_ATTEST_REQUEST),
              'relayer malformed step non-blocking cancel'
            ),
            /malformed chunk step on attest/
          );
        }
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(unhandled.length, 0, 'must not emit unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('enforces maxBytes UTF-8 serialized size bounds on relayer fallback response.json() branch', async () => {
    await withRelayerEnv(async () => {
      // 1. Valid small json()-only mock resolves cleanly
      const okTransport = await createDefaultChainTransport({
        chain: 'testnet',
        apply: true,
        maxResponseBytes: 512,
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ attestationUid: ATTEST_UID, txHash: TX_HASH }),
          }) as unknown as Response) as unknown as typeof fetch,
      });
      const receipt = await okTransport.attest(SAMPLE_ATTEST_REQUEST);
      assert.equal(receipt.attestationUid, ATTEST_UID);
      assert.equal(receipt.txHash, TX_HASH);

      // 2. Oversized ASCII json()-only payload rejects and cancels body
      let asciiCancelled = false;
      const oversizeTransport = await createDefaultChainTransport({
        chain: 'testnet',
        apply: true,
        maxResponseBytes: 256,
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
              attestationUid: ATTEST_UID,
              txHash: TX_HASH,
              padding: 'x'.repeat(300),
            }),
            body: {
              cancel() {
                asciiCancelled = true;
              },
            },
          }) as unknown as Response) as unknown as typeof fetch,
      });
      await assert.rejects(
        oversizeTransport.attest(SAMPLE_ATTEST_REQUEST),
        /exceeds maximum allowed size/
      );
      assert.equal(asciiCancelled, true);

      // 3. Multi-byte UTF-8 json()-only payload exceeding maxResponseBytes rejects
      const utf8Payload = {
        attestationUid: ATTEST_UID,
        txHash: TX_HASH,
        note: 'phở'.repeat(30),
      };
      const serialized = JSON.stringify(utf8Payload);
      const cap = serialized.length + 5; // above UTF-16 length, below UTF-8 byte length
      assert.ok(Buffer.byteLength(serialized, 'utf8') > cap);
      const utf8Transport = await createDefaultChainTransport({
        chain: 'testnet',
        apply: true,
        maxResponseBytes: cap,
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => utf8Payload,
          }) as unknown as Response) as unknown as typeof fetch,
      });
      await assert.rejects(
        utf8Transport.attest(SAMPLE_ATTEST_REQUEST),
        /exceeds maximum allowed size/
      );

      // 4. Circular / unserializable json()-only payload rejects with invalid JSON
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const circularTransport = await createDefaultChainTransport({
        chain: 'testnet',
        apply: true,
        maxResponseBytes: 1024,
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => circular,
          }) as unknown as Response) as unknown as typeof fetch,
      });
      await assert.rejects(
        circularTransport.attest(SAMPLE_ATTEST_REQUEST),
        /returned invalid JSON/
      );
    });
  });
});
