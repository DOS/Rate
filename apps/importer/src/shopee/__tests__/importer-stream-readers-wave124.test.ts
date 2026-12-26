/**
 * Wave 124 regression tests (DOS/Rate#5052):
 * - Malformed stream steps (null, primitives, arrays) after valid prior chunks throw instead of
 *   breaking out and decoding partial text/JSON across attest-product-origins, ai-spec-enricher,
 *   and http-bounded-body.
 * - Synchronous throw from reader.cancel() leaves usedReaderCancel=false and falls back to
 *   response.body.cancel() after reader.releaseLock() across all abnormal exit paths.
 * - Non-throwing reader.cancel() (resolving, rejecting, or never-settling) avoids double-cancelling
 *   response.body and emits zero unhandled rejections.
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
  BoundedBodyLimitError,
  BoundedBodyUnavailableError,
  readBoundedJsonValue,
  readBoundedResponseText,
} from '../http-bounded-body.js';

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

const MALFORMED_STEPS: readonly unknown[] = [null, undefined, 'primitive', 42, true, []];

async function raceWithDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} hung waiting for stream cleanup`));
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

describe('attest-product-origins stream reader malformed step & cancel fallback (DOS/Rate#5052)', () => {
  it('throws on malformed step after a valid prior JSON chunk instead of returning partial payload', async () => {
    const encoder = new TextEncoder();
    const validJsonBytes = encoder.encode(
      JSON.stringify({ attestationUid: ATTEST_UID, txHash: TX_HASH })
    );

    await withRelayerEnv(async () => {
      for (const badStep of MALFORMED_STEPS) {
        const events: string[] = [];
        let call = 0;
        const mockRes = {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              return {
                read() {
                  call += 1;
                  if (call === 1) {
                    return Promise.resolve({ done: false, value: validJsonBytes });
                  }
                  return Promise.resolve(badStep);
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
    });
  });

  it('falls back to response.body.cancel() after releaseLock() when reader.cancel() throws synchronously', async () => {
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
                read: () => Promise.resolve({ done: false, value: encoder.encode('x'.repeat(80)) }),
                cancel() {
                  events.push('reader.cancel');
                  throw new Error('sync reader cancel failure');
                },
                releaseLock() {
                  events.push('reader.releaseLock');
                },
              };
            },
            cancel() {
              events.push('body.cancel');
              return Promise.resolve();
            },
          },
        };
        const transport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          maxResponseBytes: 120,
          fetchImpl: (async () => mockRes as unknown as Response) as unknown as typeof fetch,
        });
        await assert.rejects(
          transport.attest(SAMPLE_ATTEST_REQUEST),
          /exceeds maximum allowed size/
        );
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
      }

      // 2. malformedStep after valid chunk
      {
        const events: string[] = [];
        let call = 0;
        const mockRes = {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              return {
                read() {
                  call += 1;
                  if (call === 1) {
                    return Promise.resolve({
                      done: false,
                      value: encoder.encode(
                        JSON.stringify({ attestationUid: ATTEST_UID, txHash: TX_HASH })
                      ),
                    });
                  }
                  return Promise.resolve([]);
                },
                cancel() {
                  events.push('reader.cancel');
                  throw new Error('sync reader cancel failure');
                },
                releaseLock() {
                  events.push('reader.releaseLock');
                },
              };
            },
            cancel() {
              events.push('body.cancel');
              return Promise.resolve();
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
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
      }

      // 3. caughtError (read rejection)
      {
        const events: string[] = [];
        const mockRes = {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              return {
                read: () => Promise.reject(new Error('socket reset')),
                cancel() {
                  events.push('reader.cancel');
                  throw new Error('sync reader cancel failure');
                },
                releaseLock() {
                  events.push('reader.releaseLock');
                },
              };
            },
            cancel() {
              events.push('body.cancel');
              return Promise.resolve();
            },
          },
        };
        const transport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          fetchImpl: (async () => mockRes as unknown as Response) as unknown as typeof fetch,
        });
        await assert.rejects(transport.attest(SAMPLE_ATTEST_REQUEST), /socket reset/);
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
      }
    });
  });

  it('avoids double-cancelling response.body when reader.cancel() returns a rejected or never-settling promise with zero unhandled rejections', async () => {
    const encoder = new TextEncoder();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      await withRelayerEnv(async () => {
        for (const cancelImpl of [
          () => Promise.resolve(),
          () => Promise.reject(new Error('async cancel failed')),
          () => new Promise<void>(() => {}),
        ]) {
          const events: string[] = [];
          let call = 0;
          const mockRes = {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              getReader() {
                return {
                  read() {
                    call += 1;
                    if (call === 1) {
                      return Promise.resolve({ done: false, value: encoder.encode('{"ok":true}') });
                    }
                    return Promise.resolve(null);
                  },
                  cancel() {
                    events.push('reader.cancel');
                    return cancelImpl();
                  },
                  releaseLock() {
                    events.push('reader.releaseLock');
                  },
                };
              },
              cancel() {
                events.push('body.cancel');
                return Promise.resolve();
              },
            },
          };
          const transport = await createDefaultChainTransport({
            chain: 'testnet',
            apply: true,
            fetchImpl: (async () => mockRes as unknown as Response) as unknown as typeof fetch,
          });
          await assert.rejects(
            raceWithDeadline(
              transport.attest(SAMPLE_ATTEST_REQUEST),
              'relayer non-double-cancel check'
            ),
            /malformed chunk step on attest/
          );
          assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
        }
      });

      await new Promise(resolve => setTimeout(resolve, 15));
      assert.equal(unhandled.length, 0, 'must not emit unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('ai-spec-enricher stream reader malformed step & cancel fallback (DOS/Rate#5052)', () => {
  it('throws on malformed step after a valid prior chunk instead of returning partial text or JSON', async () => {
    const encoder = new TextEncoder();

    for (const badStep of MALFORMED_STEPS) {
      // readResponseTextBounded
      {
        const events: string[] = [];
        let call = 0;
        const mockRes = {
          body: {
            getReader() {
              return {
                read() {
                  call += 1;
                  if (call === 1) {
                    return Promise.resolve({ done: false, value: encoder.encode('{"ok":true}') });
                  }
                  return Promise.resolve(badStep);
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

        await assert.rejects(readResponseTextBounded(mockRes, 1024), /malformed step/);
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
      }

      // readResponseJsonBounded
      {
        const events: string[] = [];
        let call = 0;
        const mockRes = {
          body: {
            getReader() {
              return {
                read() {
                  call += 1;
                  if (call === 1) {
                    return Promise.resolve({ done: false, value: encoder.encode('{"ok":true}') });
                  }
                  return Promise.resolve(badStep);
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

        await assert.rejects(readResponseJsonBounded(mockRes, 1024), /malformed step/);
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
      }
    }
  });

  it('falls back to response.body.cancel() after releaseLock() when reader.cancel() throws synchronously', async () => {
    const encoder = new TextEncoder();

    // 1. exceededLimit
    {
      const events: string[] = [];
      const mockRes = {
        body: {
          getReader() {
            return {
              read: () => Promise.resolve({ done: false, value: encoder.encode('a'.repeat(80)) }),
              cancel() {
                events.push('reader.cancel');
                throw new Error('sync reader cancel throw');
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
            return Promise.resolve();
          },
        },
      } as unknown as Response;

      await assert.rejects(readResponseTextBounded(mockRes, 120), ResponseSizeLimitError);
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
    }

    // 2. truncated (truncateOnLimit: true) still returns truncated text and falls back to body.cancel()
    {
      const events: string[] = [];
      const mockRes = {
        body: {
          getReader() {
            return {
              read: () => Promise.resolve({ done: false, value: encoder.encode('b'.repeat(80)) }),
              cancel() {
                events.push('reader.cancel');
                throw new Error('sync reader cancel throw');
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
            return Promise.resolve();
          },
        },
      } as unknown as Response;

      const text = await readResponseTextBounded(mockRes, 120, undefined, {
        truncateOnLimit: true,
      });
      assert.equal(text, 'b'.repeat(120));
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
    }

    // 3. malformedStep after valid chunk
    {
      const events: string[] = [];
      let call = 0;
      const mockRes = {
        body: {
          getReader() {
            return {
              read() {
                call += 1;
                if (call === 1) {
                  return Promise.resolve({ done: false, value: encoder.encode('partial') });
                }
                return Promise.resolve(42);
              },
              cancel() {
                events.push('reader.cancel');
                throw new Error('sync reader cancel throw');
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
            return Promise.resolve();
          },
        },
      } as unknown as Response;

      await assert.rejects(readResponseTextBounded(mockRes, 1024), /malformed step/);
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
    }

    // 4. caughtError (AbortSignal timeout)
    {
      const events: string[] = [];
      const controller = new AbortController();
      const mockRes = {
        body: {
          getReader() {
            return {
              read: () => new Promise(() => {}),
              cancel() {
                events.push('reader.cancel');
                throw new Error('sync reader cancel throw');
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
            return Promise.resolve();
          },
        },
      } as unknown as Response;

      const timer = setTimeout(() => controller.abort(), 15);
      try {
        await assert.rejects(
          readResponseTextBounded(mockRes, 1024, controller.signal),
          (err: unknown) => err instanceof Error && err.name === 'AbortError'
        );
      } finally {
        clearTimeout(timer);
      }
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
    }
  });

  it('avoids double-cancelling response.body when reader.cancel() returns a rejected or never-settling promise with zero unhandled rejections', async () => {
    const encoder = new TextEncoder();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      for (const cancelImpl of [
        () => Promise.resolve(),
        () => Promise.reject(new Error('async cancel failed')),
        () => new Promise<void>(() => {}),
      ]) {
        const events: string[] = [];
        let call = 0;
        const mockRes = {
          body: {
            getReader() {
              return {
                read() {
                  call += 1;
                  if (call === 1) {
                    return Promise.resolve({ done: false, value: encoder.encode('{"ok":true}') });
                  }
                  return Promise.resolve(null);
                },
                cancel() {
                  events.push('reader.cancel');
                  return cancelImpl();
                },
                releaseLock() {
                  events.push('reader.releaseLock');
                },
              };
            },
            cancel() {
              events.push('body.cancel');
              return Promise.resolve();
            },
          },
        } as unknown as Response;

        await assert.rejects(
          raceWithDeadline(readResponseTextBounded(mockRes, 1024), 'enricher non-double-cancel'),
          /malformed step/
        );
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
      }

      await new Promise(resolve => setTimeout(resolve, 15));
      assert.equal(unhandled.length, 0, 'must not emit unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('http-bounded-body stream reader malformed step & cancel fallback (DOS/Rate#5052)', () => {
  it('throws BoundedBodyUnavailableError on malformed step after a valid prior chunk instead of returning partial text or JSON', async () => {
    const encoder = new TextEncoder();

    for (const badStep of MALFORMED_STEPS) {
      // readBoundedResponseText
      {
        const events: string[] = [];
        let call = 0;
        const mockRes = {
          body: {
            getReader() {
              return {
                read() {
                  call += 1;
                  if (call === 1) {
                    return Promise.resolve({ done: false, value: encoder.encode('{"ok":true}') });
                  }
                  return Promise.resolve(badStep);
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

        await assert.rejects(
          readBoundedResponseText(mockRes, { maxBytes: 1024 }),
          (err: unknown) =>
            err instanceof BoundedBodyUnavailableError && /malformed step/.test(err.message)
        );
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
      }

      // readBoundedJsonValue
      {
        const events: string[] = [];
        let call = 0;
        const mockRes = {
          body: {
            getReader() {
              return {
                read() {
                  call += 1;
                  if (call === 1) {
                    return Promise.resolve({ done: false, value: encoder.encode('{"ok":true}') });
                  }
                  return Promise.resolve(badStep);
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

        await assert.rejects(
          readBoundedJsonValue(mockRes, { maxBytes: 1024 }),
          (err: unknown) =>
            err instanceof BoundedBodyUnavailableError && /malformed step/.test(err.message)
        );
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
      }
    }
  });

  it('falls back to response.body.cancel() after releaseLock() when reader.cancel() throws synchronously or is missing', async () => {
    const encoder = new TextEncoder();

    // 1. exceededLimit
    {
      const events: string[] = [];
      const mockRes = {
        body: {
          getReader() {
            return {
              read: () => Promise.resolve({ done: false, value: encoder.encode('a'.repeat(80)) }),
              cancel() {
                events.push('reader.cancel');
                throw new Error('sync reader cancel throw');
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
            return Promise.resolve();
          },
        },
      };

      await assert.rejects(
        readBoundedResponseText(mockRes, { maxBytes: 120 }),
        BoundedBodyLimitError
      );
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
    }

    // 2. truncated (truncateOnLimit: true)
    {
      const events: string[] = [];
      const mockRes = {
        body: {
          getReader() {
            return {
              read: () => Promise.resolve({ done: false, value: encoder.encode('b'.repeat(80)) }),
              cancel() {
                events.push('reader.cancel');
                throw new Error('sync reader cancel throw');
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
            return Promise.resolve();
          },
        },
      };

      const text = await readBoundedResponseText(mockRes, {
        maxBytes: 120,
        truncateOnLimit: true,
      });
      assert.equal(text, 'b'.repeat(120));
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
    }

    // 3. malformedStep after valid chunk
    {
      const events: string[] = [];
      let call = 0;
      const mockRes = {
        body: {
          getReader() {
            return {
              read() {
                call += 1;
                if (call === 1) {
                  return Promise.resolve({ done: false, value: encoder.encode('partial') });
                }
                return Promise.resolve('not-an-object');
              },
              cancel() {
                events.push('reader.cancel');
                throw new Error('sync reader cancel throw');
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
            return Promise.resolve();
          },
        },
      };

      await assert.rejects(
        readBoundedResponseText(mockRes, { maxBytes: 1024 }),
        BoundedBodyUnavailableError
      );
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
    }

    // 4. caughtError (AbortSignal timeout)
    {
      const events: string[] = [];
      const controller = new AbortController();
      const mockRes = {
        body: {
          getReader() {
            return {
              read: () => new Promise(() => {}),
              cancel() {
                events.push('reader.cancel');
                throw new Error('sync reader cancel throw');
              },
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
            return Promise.resolve();
          },
        },
      };

      const timer = setTimeout(() => controller.abort(), 15);
      try {
        await assert.rejects(
          readBoundedResponseText(mockRes, { maxBytes: 1024, signal: controller.signal }),
          (err: unknown) => err instanceof Error && err.name === 'AbortError'
        );
      } finally {
        clearTimeout(timer);
      }
      assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock', 'body.cancel']);
    }

    // 5. Missing reader.cancel still falls back to response.body.cancel() after releaseLock()
    {
      const events: string[] = [];
      const mockRes = {
        body: {
          getReader() {
            return {
              read: () => Promise.reject(new Error('stream read boom')),
              releaseLock() {
                events.push('reader.releaseLock');
              },
            };
          },
          cancel() {
            events.push('body.cancel');
            return Promise.resolve();
          },
        },
      };

      await assert.rejects(
        readBoundedResponseText(mockRes, { maxBytes: 1024 }),
        /stream read boom/
      );
      assert.deepEqual(events, ['reader.releaseLock', 'body.cancel']);
    }

    // 6. Real WHATWG Response where reading chunk 1 sets response.bodyUsed=true still cancels underlying stream on sync reader.cancel() throw
    {
      let underlyingCancelled = false;
      let chunksSent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksSent += 1;
          controller.enqueue(encoder.encode('c'.repeat(80)));
          if (chunksSent >= 10) {
            controller.close();
          }
        },
        cancel() {
          underlyingCancelled = true;
        },
      });
      const realResponse = new Response(stream, { status: 200 });
      const origGetReader = realResponse.body!.getReader.bind(realResponse.body);
      let sawReaderCancelThrow = false;
      Object.defineProperty(realResponse.body!, 'getReader', {
        configurable: true,
        value() {
          const reader = origGetReader();
          return {
            read: () => reader.read(),
            cancel() {
              sawReaderCancelThrow = true;
              throw new Error('sync cancel throw on real Response reader');
            },
            releaseLock: () => reader.releaseLock(),
          };
        },
      });

      await assert.rejects(
        readBoundedResponseText(realResponse, { maxBytes: 120 }),
        BoundedBodyLimitError
      );
      assert.equal(sawReaderCancelThrow, true);
      assert.equal(realResponse.bodyUsed, true);
      assert.equal(
        underlyingCancelled,
        true,
        'fallback body.cancel() must still cancel disturbed real Response stream after releaseLock()'
      );
    }
  });

  it('avoids double-cancelling response.body when reader.cancel() returns a rejected or never-settling promise, and never cancels on clean EOF', async () => {
    const encoder = new TextEncoder();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      for (const cancelImpl of [
        () => Promise.resolve(),
        () => Promise.reject(new Error('async cancel failed')),
        () => new Promise<void>(() => {}),
      ]) {
        const events: string[] = [];
        let call = 0;
        const mockRes = {
          body: {
            getReader() {
              return {
                read() {
                  call += 1;
                  if (call === 1) {
                    return Promise.resolve({ done: false, value: encoder.encode('{"ok":true}') });
                  }
                  return Promise.resolve(null);
                },
                cancel() {
                  events.push('reader.cancel');
                  return cancelImpl();
                },
                releaseLock() {
                  events.push('reader.releaseLock');
                },
              };
            },
            cancel() {
              events.push('body.cancel');
              return Promise.resolve();
            },
          },
        };

        await assert.rejects(
          raceWithDeadline(
            readBoundedResponseText(mockRes, { maxBytes: 1024 }),
            'http-bounded-body non-double-cancel'
          ),
          BoundedBodyUnavailableError
        );
        assert.deepEqual(events, ['reader.cancel', 'reader.releaseLock']);
      }

      // Clean EOF calls releaseLock() only
      {
        const events: string[] = [];
        let call = 0;
        const mockRes = {
          body: {
            getReader() {
              return {
                read() {
                  call += 1;
                  if (call === 1) {
                    return Promise.resolve({ done: false, value: encoder.encode('{"ok":true}') });
                  }
                  return Promise.resolve({ done: true, value: undefined });
                },
                cancel() {
                  events.push('reader.cancel');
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

        const parsed = await readBoundedJsonValue(mockRes, { maxBytes: 1024 });
        assert.deepEqual(parsed, { ok: true });
        assert.deepEqual(events, ['reader.releaseLock']);
      }

      await new Promise(resolve => setTimeout(resolve, 15));
      assert.equal(unhandled.length, 0, 'must not emit unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
