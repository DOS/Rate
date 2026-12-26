import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readBoundedJsonBody } from '../api-handler';
import {
  MAX_ACCESSTRADE_RESPONSE_BYTES,
  getCachedLiveCoupons,
} from '../accesstrade-coupons';
import {
  GOOGLE_PLACES_DAILY_CAP_ENV,
  GOOGLE_PLACES_KEY_ENV,
  MAX_PLACES_JSON_BYTES,
  createGooglePlacesPhotoClient,
  createNodeFetch,
} from '../google-places-photos';
import { submitIndexNowUrls } from '@/lib/indexnow';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  readLinkedVerifiedBusinessWithClient,
  readSellerRepliesWithClient,
} from '@/app/[locale]/merchants/[id]/merchant-v5-data';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcRoot = join(testDir, '..', '..', '..');

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const BUSINESS_ID = '55555555-5555-4555-8555-555555555555';
const REVIEW_ID = '77777777-7777-4777-8777-777777777771';
const PLACE_ID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';

const PLACES_ENV = {
  [GOOGLE_PLACES_KEY_ENV]: 'test-key-wave121',
  [GOOGLE_PLACES_DAILY_CAP_ENV]: '20',
};

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${ms}ms waiting for ${label}`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe('Wave 121: static hygiene across target files (DOS/Rate#5015)', () => {
  it('uses non-blocking stream teardown and drops redundant await / safeCancelReader', () => {
    const apiHandlerSrc = readFileSync(
      join(webSrcRoot, 'server/rate/api-handler.ts'),
      'utf8'
    );
    const fetchResponseSrc = readFileSync(
      join(webSrcRoot, 'lib/fetch-response.ts'),
      'utf8'
    );
    const accesstradeSrc = readFileSync(
      join(webSrcRoot, 'server/rate/accesstrade-coupons.ts'),
      'utf8'
    );
    const googlePlacesSrc = readFileSync(
      join(webSrcRoot, 'server/rate/google-places-photos.ts'),
      'utf8'
    );
    const indexNowSrc = readFileSync(
      join(webSrcRoot, 'lib/indexnow.ts'),
      'utf8'
    );
    const merchantV5Src = readFileSync(
      join(webSrcRoot, 'app/[locale]/merchants/[id]/merchant-v5-data.ts'),
      'utf8'
    );

    assert.equal(
      /\bsafeCancelReader\b/.test(apiHandlerSrc),
      false,
      'api-handler.ts must remove blocking safeCancelReader'
    );
    assert.match(apiHandlerSrc, /\bcancelStreamReaderBestEffort\(/);
    assert.match(apiHandlerSrc, /\breleaseStreamReaderLockBestEffort\(/);
    assert.match(apiHandlerSrc, /\bcancelUnreadResponseBody\(request\)/);

    assert.equal(
      /\bawait\s+cancelUnreadResponseBody\(/.test(accesstradeSrc),
      false,
      'accesstrade-coupons.ts must not await synchronous cancelUnreadResponseBody'
    );
    assert.equal(
      /\bawait\s+cancelUnreadResponseBody\(/.test(indexNowSrc),
      false,
      'indexnow.ts must not await synchronous cancelUnreadResponseBody'
    );
    assert.match(fetchResponseSrc, /\bcancelStreamReaderBestEffort\(/);
    assert.match(fetchResponseSrc, /\breleaseStreamReaderLockBestEffort\(/);
    assert.match(fetchResponseSrc, /\bcancelUnreadResponseBody\(/);
    assert.match(accesstradeSrc, /\breadBoundedJsonResponse\(/);
    assert.match(googlePlacesSrc, /\breadBoundedJsonResponse\(/);
    assert.match(googlePlacesSrc, /\bcancelUnreadResponseBody\(response\)/);
    assert.match(merchantV5Src, /\bRateDataUnavailableError\b/);
  });
});

describe('Wave 121: api-handler readBoundedJsonBody non-blocking cancel & lock release', () => {
  it('resolves promptly when reader.cancel() never settles on oversized body and releases lock', async () => {
    let cancelCalls = 0;
    let releaseCalls = 0;
    const req = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              return { done: false, value: new Uint8Array(64) };
            },
            cancel() {
              cancelCalls += 1;
              return new Promise(() => {});
            },
            releaseLock() {
              releaseCalls += 1;
            },
          };
        },
      },
    } as unknown as Request;

    const result = await withTimeout(
      readBoundedJsonBody(req, 16),
      200,
      'readBoundedJsonBody oversized never-settling cancel'
    );
    assert.deepEqual(result, { tooLarge: true });
    assert.equal(cancelCalls, 1);
    assert.equal(releaseCalls, 1);
  });

  it('resolves promptly when reader.cancel() never settles on invalid chunk and releases lock', async () => {
    let cancelCalls = 0;
    let releaseCalls = 0;
    const req = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              return { done: false, value: 'bad-chunk' };
            },
            cancel() {
              cancelCalls += 1;
              return new Promise(() => {});
            },
            releaseLock() {
              releaseCalls += 1;
            },
          };
        },
      },
    } as unknown as Request;

    const result = await withTimeout(
      readBoundedJsonBody(req, 64),
      200,
      'readBoundedJsonBody invalid chunk never-settling cancel'
    );
    assert.deepEqual(result, { tooLarge: false, value: null });
    assert.equal(cancelCalls, 1);
    assert.equal(releaseCalls, 1);
  });

  it('cancels and releases lock without blocking when reader.read() rejects while propagating error', async () => {
    let cancelCalls = 0;
    let releaseCalls = 0;
    const req = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              throw new Error('stream failed mid-read');
            },
            cancel() {
              cancelCalls += 1;
              return new Promise(() => {});
            },
            releaseLock() {
              releaseCalls += 1;
            },
          };
        },
      },
    } as unknown as Request;

    await withTimeout(
      assert.rejects(() => readBoundedJsonBody(req, 64), {
        message: 'stream failed mid-read',
      }),
      200,
      'readBoundedJsonBody propagating read rejection'
    );
    assert.equal(cancelCalls, 1);
    assert.equal(releaseCalls, 1);
  });

  it('calls cancelUnreadResponseBody non-blockingly on oversized Content-Length and malformed readers', async () => {
    let oversizedBodyCancelCalls = 0;
    let getReaderCalls = 0;
    const oversizedHeaderReq = {
      headers: new Headers({ 'content-length': '999999' }),
      body: {
        getReader() {
          getReaderCalls += 1;
          return {};
        },
        cancel() {
          oversizedBodyCancelCalls += 1;
          return new Promise(() => {});
        },
      },
    } as unknown as Request;

    const oversizedResult = await withTimeout(
      readBoundedJsonBody(oversizedHeaderReq, 64),
      200,
      'oversized Content-Length non-blocking cancel'
    );
    assert.deepEqual(oversizedResult, { tooLarge: true });
    assert.equal(oversizedBodyCancelCalls, 1);
    assert.equal(getReaderCalls, 0);

    // Body without getReader
    let noGetReaderCancelCalls = 0;
    const noGetReaderReq = {
      headers: new Headers(),
      body: {
        cancel() {
          noGetReaderCancelCalls += 1;
          return new Promise(() => {});
        },
      },
    } as unknown as Request;
    assert.deepEqual(
      await withTimeout(
        readBoundedJsonBody(noGetReaderReq, 64),
        200,
        'body missing getReader'
      ),
      { tooLarge: false, value: null }
    );
    assert.equal(noGetReaderCancelCalls, 1);

    // Malformed reader missing .read()
    let malformedReaderCancelCalls = 0;
    let malformedReaderReleaseCalls = 0;
    let malformedBodyCancelCalls = 0;
    const malformedReaderReq = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            cancel() {
              malformedReaderCancelCalls += 1;
              return new Promise(() => {});
            },
            releaseLock() {
              malformedReaderReleaseCalls += 1;
            },
          };
        },
        cancel() {
          malformedBodyCancelCalls += 1;
          return new Promise(() => {});
        },
      },
    } as unknown as Request;
    assert.deepEqual(
      await withTimeout(
        readBoundedJsonBody(malformedReaderReq, 64),
        200,
        'malformed reader missing read()'
      ),
      { tooLarge: false, value: null }
    );
    assert.equal(malformedReaderCancelCalls, 1);
    assert.equal(malformedReaderReleaseCalls, 1);
    assert.equal(malformedBodyCancelCalls, 1);
  });

  it('releases lock after a valid JSON stream read', async () => {
    const encoded = new TextEncoder().encode(JSON.stringify({ ok: true }));
    let readIndex = 0;
    let releaseCalls = 0;
    const req = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              if (readIndex === 0) {
                readIndex += 1;
                return { done: false, value: encoded };
              }
              return { done: true, value: undefined };
            },
            releaseLock() {
              releaseCalls += 1;
            },
          };
        },
      },
    } as unknown as Request;

    assert.deepEqual(await readBoundedJsonBody(req, 256), {
      tooLarge: false,
      value: { ok: true },
    });
    assert.equal(releaseCalls, 1);
  });
});

describe('Wave 121: accesstrade-coupons bounded JSON reader, AbortSignal racing & non-blocking cancel', () => {
  it('enforces 512 KB cap on streamed responses without awaiting never-settling reader.cancel()', async () => {
    assert.equal(MAX_ACCESSTRADE_RESPONSE_BYTES, 512 * 1024);

    let cancelCalls = 0;
    let releaseCalls = 0;
    let chunksRead = 0;
    const chunk = new Uint8Array(128 * 1024).fill(65); // 128 KB per chunk

    const result = await withTimeout(
      getCachedLiveCoupons({
        apiKey: 'TestKey123',
        fetchFn: (async (input) => {
          if (String(input).includes('domain=tiki.vn')) {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    id: 'tiki-ok',
                    domain: 'tiki.vn',
                    content: 'Save 20K',
                    link: 'https://tiki.vn/deal',
                    end_time: '2099-12-31',
                    coupons: [
                      { coupon_code: 'TIKI20K', coupon_desc: 'Save 20K' },
                    ],
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              getReader() {
                return {
                  async read() {
                    chunksRead += 1;
                    return { done: false, value: chunk };
                  },
                  cancel() {
                    cancelCalls += 1;
                    return new Promise(() => {});
                  },
                  releaseLock() {
                    releaseCalls += 1;
                  },
                };
              },
            },
          } as unknown as Response;
        }) as typeof fetch,
      }),
      500,
      'accesstrade oversized stream'
    );

    assert.equal(result.length, 1);
    assert.equal(result[0]?.code, 'TIKI20K');
    assert.equal(chunksRead, 5, 'stops immediately once 512 KB cap is crossed');
    assert.equal(cancelCalls, 1);
    assert.equal(releaseCalls, 1);
  });

  it('rejects oversized Content-Length and cancels non-OK bodies non-blockingly', async () => {
    let oversizedCancel = 0;
    let oversizedGetReader = 0;
    let notFoundCancel = 0;

    const result = await withTimeout(
      getCachedLiveCoupons({
        apiKey: 'TestKey123',
        fetchFn: (async (input) => {
          if (String(input).includes('domain=tiki.vn')) {
            return {
              ok: false,
              status: 404,
              headers: new Headers(),
              body: {
                cancel() {
                  notFoundCancel += 1;
                  return new Promise(() => {});
                },
              },
            } as unknown as Response;
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers({
              'content-length': String(MAX_ACCESSTRADE_RESPONSE_BYTES + 1),
            }),
            body: {
              getReader() {
                oversizedGetReader += 1;
                return {};
              },
              cancel() {
                oversizedCancel += 1;
                return new Promise(() => {});
              },
            },
          } as unknown as Response;
        }) as typeof fetch,
      }),
      500,
      'accesstrade Content-Length + 404 cancel'
    );

    assert.deepEqual(result, []);
    assert.equal(oversizedCancel, 1);
    assert.equal(oversizedGetReader, 0);
    assert.equal(notFoundCancel, 1);
  });

  it('races stalled response bodies against AbortSignal without hanging or leaking rejections', async () => {
    let cancelCalls = 0;
    let releaseCalls = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const result = await withTimeout(
        getCachedLiveCoupons({
          apiKey: 'TestKey123',
          timeoutMs: 40,
          fetchFn: (async () =>
            ({
              ok: true,
              status: 200,
              headers: new Headers(),
              body: {
                getReader() {
                  let rejectRead: ((err: Error) => void) | null = null;
                  return {
                    read() {
                      return new Promise((_resolve, reject) => {
                        rejectRead = reject;
                      });
                    },
                    cancel() {
                      cancelCalls += 1;
                      queueMicrotask(() => {
                        rejectRead?.(new Error('reader cancelled after abort'));
                      });
                      return new Promise(() => {});
                    },
                    releaseLock() {
                      releaseCalls += 1;
                    },
                  };
                },
              },
            }) as unknown as Response) as typeof fetch,
        }),
        600,
        'accesstrade stalled body abort race'
      );

      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(result, []);
      assert.equal(cancelCalls, 2);
      assert.equal(releaseCalls, 2);
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('Wave 121: google-places-photos bounded JSON reader, AbortSignal racing & 404 cancel', () => {
  it('enforces 256 KB cap on streamed Google Places responses and refunds unused photo calls', async () => {
    assert.equal(MAX_PLACES_JSON_BYTES, 256 * 1024);

    let cancelCalls = 0;
    let releaseCalls = 0;
    let chunksRead = 0;
    const chunk = new Uint8Array(64 * 1024).fill(65); // 64 KB per chunk

    const client = createGooglePlacesPhotoClient({
      env: PLACES_ENV,
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              return {
                async read() {
                  chunksRead += 1;
                  return { done: false, value: chunk };
                },
                cancel() {
                  cancelCalls += 1;
                  return new Promise(() => {});
                },
                releaseLock() {
                  releaseCalls += 1;
                },
              };
            },
          },
        }) as unknown as Response) as typeof fetch,
    });

    const result = await withTimeout(
      client.fetchPlacePhotos(PLACE_ID, { count: 3 }),
      500,
      'google places oversized details stream'
    );
    assert.equal(result, null);
    assert.equal(chunksRead, 5, 'stops immediately once 256 KB cap is crossed');
    assert.equal(cancelCalls, 1);
    assert.equal(releaseCalls, 1);
    assert.equal(client.state().spentToday, 1, 'refunds unissued photo calls');
    assert.equal(client.state().breakerOpen, false);
  });

  it('keeps breaker closed when createNodeFetch rejects an oversized HTTP response (> 256 KB)', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"pad":"' + 'x'.repeat(MAX_PLACES_JSON_BYTES + 4096) + '"}');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as { port: number };
    const nodeFetch = createNodeFetch();
    try {
      const client = createGooglePlacesPhotoClient({
        env: PLACES_ENV,
        fetchImpl: ((_input, init) =>
          nodeFetch(
            `http://127.0.0.1:${port}/v1/places/x`,
            init
          )) as typeof fetch,
      });
      const result = await withTimeout(
        client.fetchPlacePhotos(PLACE_ID, { count: 2 }),
        1_000,
        'google places createNodeFetch oversized response'
      );
      assert.equal(result, null);
      assert.equal(client.state().breakerOpen, false);
      assert.equal(client.state().spentToday, 1);
    } finally {
      server.close();
    }
  });

  it('cancels unread 404 response body non-blockingly and keeps breaker closed', async () => {
    let cancelCalls = 0;
    const client = createGooglePlacesPhotoClient({
      env: PLACES_ENV,
      fetchImpl: (async () =>
        ({
          ok: false,
          status: 404,
          headers: new Headers(),
          body: {
            cancel() {
              cancelCalls += 1;
              return new Promise(() => {});
            },
          },
        }) as unknown as Response) as typeof fetch,
    });

    const result = await withTimeout(
      client.fetchPlacePhotos(PLACE_ID, { count: 1 }),
      200,
      'google places 404 non-blocking cancel'
    );
    assert.equal(result, null);
    assert.equal(cancelCalls, 1);
    assert.equal(client.state().breakerOpen, false);
  });

  it('caps oversized error bodies (500 / 429) while still opening the expected breaker', async () => {
    let cancelCalls = 0;
    let getReaderCalls = 0;
    const client = createGooglePlacesPhotoClient({
      env: PLACES_ENV,
      fetchImpl: (async () =>
        ({
          ok: false,
          status: 503,
          headers: new Headers({
            'content-length': String(MAX_PLACES_JSON_BYTES + 1024),
          }),
          body: {
            getReader() {
              getReaderCalls += 1;
              return {};
            },
            cancel() {
              cancelCalls += 1;
              return new Promise(() => {});
            },
          },
        }) as unknown as Response) as typeof fetch,
    });

    const result = await withTimeout(
      client.fetchPlacePhotos(PLACE_ID, { count: 1 }),
      200,
      'google places oversized 503 body'
    );
    assert.equal(result, null);
    assert.equal(cancelCalls, 1);
    assert.equal(getReaderCalls, 0);
    assert.equal(client.state().breakerOpen, true);
  });

  it('races stalled Google Places response bodies against AbortSignal and opens outage breaker', async () => {
    let cancelCalls = 0;
    let releaseCalls = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const client = createGooglePlacesPhotoClient({
        env: PLACES_ENV,
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              getReader() {
                let rejectRead: ((err: Error) => void) | null = null;
                return {
                  read() {
                    return new Promise((_resolve, reject) => {
                      rejectRead = reject;
                    });
                  },
                  cancel() {
                    cancelCalls += 1;
                    queueMicrotask(() => {
                      rejectRead?.(new Error('places stream aborted'));
                    });
                    return new Promise(() => {});
                  },
                  releaseLock() {
                    releaseCalls += 1;
                  },
                };
              },
            },
          }) as unknown as Response) as typeof fetch,
      });

      const result = await withTimeout(
        client.fetchPlacePhotos(PLACE_ID, { count: 1, timeoutMs: 500 }),
        1_200,
        'google places stalled body abort race'
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(result, null);
      assert.equal(cancelCalls, 1);
      assert.equal(releaseCalls, 1);
      assert.equal(client.state().breakerOpen, true);
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('Wave 121: indexnow non-blocking cancelUnreadResponseBody', () => {
  it('resolves promptly even when response.body.cancel() never settles', async () => {
    let cancelCalls = 0;
    const res = await withTimeout(
      submitIndexNowUrls(['https://rate.vn/deals'], {
        apiKey: 'rate-vn-key-wave121',
        fetchFn: (async () =>
          ({
            status: 202,
            body: {
              cancel() {
                cancelCalls += 1;
                return new Promise(() => {});
              },
            },
          }) as unknown as Response) as typeof fetch,
      }),
      200,
      'indexnow non-blocking body cancel'
    );
    assert.equal(res.ok, true);
    assert.equal(res.skipped, false);
    if (!res.skipped) {
      assert.equal(res.status, 202);
    }
    assert.equal(cancelCalls, 1);
  });
});

describe('Wave 121: merchant-v5-data PostgREST envelope validation prevents 5xx negative caching', () => {
  const defaultBizEnvelope = {
    data: [
      {
        id: BUSINESS_ID,
        slug: 'verified-shop-vn',
        name: 'Verified Shop VN',
        primary_domain: 'shop.vn',
        verification_status: 'verified',
      },
    ],
    error: null,
    status: 200,
  };

  function makeMerchantClient(
    listingEnvelope: unknown,
    options?: {
      readonly bizEnvelope?: unknown;
      readonly hasBizEnvelope?: boolean;
    }
  ) {
    const resolvedBizEnvelope = options?.hasBizEnvelope
      ? options.bizEnvelope
      : defaultBizEnvelope;
    return {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              order: () => ({
                limit: async () => listingEnvelope as never,
              }),
            }),
          }),
          in: () => ({
            eq: () => ({
              order: () => ({
                limit: async () => resolvedBizEnvelope as never,
              }),
            }),
          }),
        }),
      }),
    };
  }

  function makeReplyClient(envelope: unknown) {
    return {
      from: () => ({
        select: () => ({
          in: async () => envelope as never,
        }),
      }),
    };
  }

  it('throws RateDataUnavailableError in readLinkedVerifiedBusinessWithClient on 5xx, non-record, and non-array envelopes when throwOnError is true', async () => {
    const validListings = {
      data: [{ business_id: BUSINESS_ID }],
      error: null,
      status: 200,
    };

    const badEnvelopes: unknown[] = [
      { data: null, error: null, status: 503 },
      { data: [], error: null, status: 502 },
      { data: null, error: null, status: 500 },
      { data: null, error: null, status: 200 },
      { data: { bad: true }, error: null, status: 200 },
      null,
      undefined,
      '503 Service Unavailable',
      [],
    ];

    for (const bad of badEnvelopes) {
      // Failure on business_listings query
      await assert.rejects(
        () =>
          readLinkedVerifiedBusinessWithClient(
            makeMerchantClient(bad),
            MERCHANT_ID,
            { throwOnError: true }
          ),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `business_listings envelope ${JSON.stringify(bad)} must throw RateDataUnavailableError`
      );
      // Fail-open when throwOnError is false
      assert.equal(
        await readLinkedVerifiedBusinessWithClient(
          makeMerchantClient(bad),
          MERCHANT_ID
        ),
        null
      );

      // Failure on businesses query
      await assert.rejects(
        () =>
          readLinkedVerifiedBusinessWithClient(
            makeMerchantClient(validListings, {
              hasBizEnvelope: true,
              bizEnvelope: bad,
            }),
            MERCHANT_ID,
            { throwOnError: true }
          ),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `businesses envelope ${JSON.stringify(bad)} must throw RateDataUnavailableError`
      );
      // Fail-open when throwOnError is false
      assert.equal(
        await readLinkedVerifiedBusinessWithClient(
          makeMerchantClient(validListings, {
            hasBizEnvelope: true,
            bizEnvelope: bad,
          }),
          MERCHANT_ID
        ),
        null
      );
    }

    // Legitimate empty array is NOT an outage and resolves to null cleanly
    assert.equal(
      await readLinkedVerifiedBusinessWithClient(
        makeMerchantClient({ data: [], error: null, status: 200 }),
        MERCHANT_ID,
        { throwOnError: true }
      ),
      null
    );
  });

  it('throws RateDataUnavailableError in readSellerRepliesWithClient on 5xx, non-record, and non-array envelopes when throwOnError is true', async () => {
    const badEnvelopes: unknown[] = [
      { data: null, error: null, status: 503 },
      { data: [], error: null, status: 503 },
      { data: null, error: null, status: 500 },
      { data: null, error: null, status: 200 },
      { data: 'invalid', error: null, status: 200 },
      null,
      undefined,
      '502 Bad Gateway',
      [],
    ];

    for (const bad of badEnvelopes) {
      await assert.rejects(
        () =>
          readSellerRepliesWithClient(makeReplyClient(bad), [REVIEW_ID], {
            throwOnError: true,
          }),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `reviews envelope ${JSON.stringify(bad)} must throw RateDataUnavailableError`
      );
      // Fail-open when throwOnError is false
      assert.deepEqual(
        await readSellerRepliesWithClient(makeReplyClient(bad), [REVIEW_ID]),
        {}
      );
    }

    // Legitimate empty array resolves to {} cleanly
    assert.deepEqual(
      await readSellerRepliesWithClient(
        makeReplyClient({ data: [], error: null, status: 200 }),
        [REVIEW_ID],
        { throwOnError: true }
      ),
      {}
    );
  });

  it('prevents cache poisoning on error-less 503 while outer fail-open callers degrade safely and recover on retry', async () => {
    let bizCalls = 0;
    const bizCache = new Map<string, unknown>();
    async function cachedLinkedBusiness(
      client: ReturnType<typeof makeMerchantClient>
    ) {
      if (bizCache.has(MERCHANT_ID)) return bizCache.get(MERCHANT_ID);
      const val = await readLinkedVerifiedBusinessWithClient(
        client,
        MERCHANT_ID,
        { throwOnError: true }
      );
      bizCache.set(MERCHANT_ID, val);
      return val;
    }

    // Attempt 1: transient error-less 503 -> throws inside cache loader, outer caller catches & returns null
    const degradedBiz = await cachedLinkedBusiness(
      makeMerchantClient({ data: null, error: null, status: 503 })
    ).catch((err: unknown) => {
      assert.ok(err instanceof RateDataUnavailableError);
      bizCalls += 1;
      return null;
    });
    assert.equal(degradedBiz, null);
    assert.equal(bizCalls, 1);
    assert.equal(
      bizCache.has(MERCHANT_ID),
      false,
      'error-less 503 must not populate cache with null'
    );

    // Attempt 2: DB recovers -> cache populates with real verified business
    const recoveredBiz = await cachedLinkedBusiness(
      makeMerchantClient({
        data: [{ business_id: BUSINESS_ID }],
        error: null,
        status: 200,
      })
    );
    assert.deepEqual(recoveredBiz, {
      id: BUSINESS_ID,
      slug: 'verified-shop-vn',
      name: 'Verified Shop VN',
      primaryDomain: 'shop.vn',
    });
    assert.equal(bizCache.has(MERCHANT_ID), true);

    // Same proof for seller replies
    const replyCache = new Map<string, Record<string, string>>();
    async function cachedReplies(client: ReturnType<typeof makeReplyClient>) {
      if (replyCache.has(REVIEW_ID)) return replyCache.get(REVIEW_ID)!;
      const val = await readSellerRepliesWithClient(client, [REVIEW_ID], {
        throwOnError: true,
      });
      replyCache.set(REVIEW_ID, val);
      return val;
    }

    const degradedReplies = await cachedReplies(
      makeReplyClient({ data: null, error: null, status: 503 })
    ).catch((err: unknown) => {
      assert.ok(err instanceof RateDataUnavailableError);
      return {};
    });
    assert.deepEqual(degradedReplies, {});
    assert.equal(
      replyCache.has(REVIEW_ID),
      false,
      'error-less 503 must not populate reply cache with {}'
    );

    const recoveredReplies = await cachedReplies(
      makeReplyClient({
        data: [{ id: REVIEW_ID, seller_reply: 'Thanks for buying!' }],
        error: null,
        status: 200,
      })
    );
    assert.deepEqual(recoveredReplies, { [REVIEW_ID]: 'Thanks for buying!' });
    assert.equal(replyCache.has(REVIEW_ID), true);
  });
});
