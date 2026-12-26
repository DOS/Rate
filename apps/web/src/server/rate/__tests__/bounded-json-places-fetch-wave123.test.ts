import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GOOGLE_PLACES_DAILY_CAP_ENV,
  GOOGLE_PLACES_KEY_ENV,
  MAX_PLACES_JSON_BYTES,
  createGooglePlacesPhotoClient,
  createNodeFetch,
} from '../google-places-photos';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcRoot = join(testDir, '..', '..', '..');

const PLACE_ID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const PLACES_ENV = {
  [GOOGLE_PLACES_KEY_ENV]: 'test-key-wave123',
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

describe('Wave 123: shared readBoundedJsonResponse deduplication guard (DOS/Rate#5041)', () => {
  it('keeps a single canonical readBoundedJsonResponse in lib/fetch-response.ts and removes duplicated local copies', () => {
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

    assert.match(
      fetchResponseSrc,
      /export async function readBoundedJsonResponse\(/
    );
    assert.match(fetchResponseSrc, /\bcancelUnreadResponseBody\(/);
    assert.match(fetchResponseSrc, /\bcancelStreamReaderBestEffort\(/);
    assert.match(fetchResponseSrc, /\breleaseStreamReaderLockBestEffort\(/);

    assert.equal(
      /\bfunction\s+readBoundedJsonResponse\b/.test(accesstradeSrc),
      false,
      'accesstrade-coupons.ts must not define a local readBoundedJsonResponse'
    );
    assert.equal(
      /\bfunction\s+readBoundedJsonResponse\b/.test(googlePlacesSrc),
      false,
      'google-places-photos.ts must not define a local readBoundedJsonResponse'
    );
    assert.match(
      accesstradeSrc,
      /import\s*\{[^}]*\breadBoundedJsonResponse\b[^}]*\}\s*from\s*['"]@\/lib\/fetch-response['"]/
    );
    assert.match(
      googlePlacesSrc,
      /import\s*\{[^}]*\breadBoundedJsonResponse\b[^}]*\}\s*from\s*['"]@\/lib\/fetch-response['"]/
    );
  });
});

describe('Wave 123: google-places-photos createNodeFetch truncated and stalled < 256 KB error responses (DOS/Rate#5041)', () => {
  it('preserves HTTP status and opens exact breaker on truncated and mid-body reset < 256 KB 401/403/429/502/404 responses', async () => {
    const cases: Array<{
      readonly status: number;
      readonly mode: 'cl-fin' | 'chunked-fin' | 'cl-rst';
      readonly expectedOpenAtMs: number | null;
      readonly expectedClosedAtMs: number | null;
    }> = [
      // 401 -> BREAKER_REFUSED_MS (15m)
      {
        status: 401,
        mode: 'cl-fin',
        expectedOpenAtMs: 14 * 60_000,
        expectedClosedAtMs: 15 * 60_000 + 1,
      },
      {
        status: 401,
        mode: 'cl-rst',
        expectedOpenAtMs: 14 * 60_000,
        expectedClosedAtMs: 15 * 60_000 + 1,
      },
      // 403 -> BREAKER_REFUSED_MS (15m)
      {
        status: 403,
        mode: 'chunked-fin',
        expectedOpenAtMs: 14 * 60_000,
        expectedClosedAtMs: 15 * 60_000 + 1,
      },
      {
        status: 403,
        mode: 'cl-rst',
        expectedOpenAtMs: 14 * 60_000,
        expectedClosedAtMs: 15 * 60_000 + 1,
      },
      // 429 -> BREAKER_QUOTA_MS (30m)
      {
        status: 429,
        mode: 'cl-fin',
        expectedOpenAtMs: 29 * 60_000,
        expectedClosedAtMs: 30 * 60_000 + 1,
      },
      {
        status: 429,
        mode: 'chunked-fin',
        expectedOpenAtMs: 29 * 60_000,
        expectedClosedAtMs: 30 * 60_000 + 1,
      },
      {
        status: 429,
        mode: 'cl-rst',
        expectedOpenAtMs: 29 * 60_000,
        expectedClosedAtMs: 30 * 60_000 + 1,
      },
      // 502 -> BREAKER_OUTAGE_MS (60s)
      {
        status: 502,
        mode: 'cl-fin',
        expectedOpenAtMs: 59_000,
        expectedClosedAtMs: 60_000 + 1,
      },
      // 404 -> skip (breaker stays closed)
      {
        status: 404,
        mode: 'cl-fin',
        expectedOpenAtMs: null,
        expectedClosedAtMs: null,
      },
    ];

    const rawServer = createNetServer((socket) => {
      socket.once('data', (buf) => {
        const firstLine = buf.toString('utf8').split('\r\n')[0] ?? '';
        const target = firstLine.split(' ')[1] ?? '/';
        const parsed = new URL(target, 'http://127.0.0.1');
        const status = Number(parsed.searchParams.get('status') ?? '500');
        const mode = parsed.searchParams.get('mode') ?? 'cl-fin';

        if (mode === 'chunked-fin') {
          socket.write(
            `HTTP/1.1 ${status} Error\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n9\r\n{"error":\r\n`
          );
          socket.end();
          return;
        }

        socket.write(
          `HTTP/1.1 ${status} Error\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"error":`
        );
        if (mode === 'cl-rst') {
          setTimeout(() => {
            socket.resetAndDestroy();
          }, 15);
          return;
        }
        socket.end();
      });
    });

    await new Promise<void>((resolve) =>
      rawServer.listen(0, '127.0.0.1', resolve)
    );
    const { port } = rawServer.address() as { port: number };
    const nodeFetch = createNodeFetch();

    try {
      for (const tc of cases) {
        let nowMs = Date.parse('2026-12-26T00:00:00Z');
        const client = createGooglePlacesPhotoClient({
          env: PLACES_ENV,
          now: () => nowMs,
          fetchImpl: ((_input, init) =>
            nodeFetch(
              `http://127.0.0.1:${port}/v1/places/x?status=${tc.status}&mode=${tc.mode}`,
              init
            )) as typeof fetch,
        });

        const result = await withTimeout(
          client.fetchPlacePhotos(PLACE_ID, { count: 2 }),
          1_500,
          `truncated ${tc.status} (${tc.mode})`
        );
        assert.equal(result, null, `${tc.status} (${tc.mode}) returns null`);
        assert.equal(
          client.state().spentToday,
          1,
          `${tc.status} (${tc.mode}) refunds unissued photo calls`
        );

        if (tc.expectedOpenAtMs === null) {
          assert.equal(
            client.state().breakerOpen,
            false,
            `${tc.status} (${tc.mode}) keeps breaker closed`
          );
        } else {
          assert.equal(
            client.state().breakerOpen,
            true,
            `${tc.status} (${tc.mode}) opens breaker immediately`
          );
          nowMs += tc.expectedOpenAtMs;
          assert.equal(
            client.state().breakerOpen,
            true,
            `${tc.status} (${tc.mode}) stays open at +${tc.expectedOpenAtMs}ms`
          );
          nowMs += (tc.expectedClosedAtMs ?? 0) - tc.expectedOpenAtMs;
          assert.equal(
            client.state().breakerOpen,
            false,
            `${tc.status} (${tc.mode}) closes at +${tc.expectedClosedAtMs}ms`
          );
        }
      }
    } finally {
      rawServer.close();
    }
  });

  it('preserves 401/403/429 breaker durations when a < 256 KB error body stalls after headers until AbortSignal fires', async () => {
    const activeSockets = new Set<import('node:net').Socket>();
    const rawServer = createNetServer((socket) => {
      activeSockets.add(socket);
      socket.on('close', () => activeSockets.delete(socket));
      socket.once('data', (buf) => {
        const firstLine = buf.toString('utf8').split('\r\n')[0] ?? '';
        const target = firstLine.split(' ')[1] ?? '/';
        const parsed = new URL(target, 'http://127.0.0.1');
        const mode = parsed.searchParams.get('mode') ?? 'stalled-cl';
        if (mode === 'no-headers') {
          // Never send headers: must reject on abort and trip 60s outage breaker.
          return;
        }
        const status = Number(parsed.searchParams.get('status') ?? '429');
        if (mode === 'stalled-chunked') {
          socket.write(
            `HTTP/1.1 ${status} Error\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n9\r\n{"error":\r\n`
          );
          return;
        }
        socket.write(
          `HTTP/1.1 ${status} Error\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"error":`
        );
      });
    });

    await new Promise<void>((resolve) =>
      rawServer.listen(0, '127.0.0.1', resolve)
    );
    const { port } = rawServer.address() as { port: number };
    const nodeFetch = createNodeFetch();

    try {
      // Direct createNodeFetch resolves synthetic status on post-header abort
      const directController = new AbortController();
      setTimeout(() => directController.abort(), 40);
      const directRes = await withTimeout(
        nodeFetch(
          `http://127.0.0.1:${port}/v1/places/x?status=429&mode=stalled-cl`,
          { signal: directController.signal }
        ),
        1_000,
        'direct stalled 429 abort'
      );
      assert.equal(directRes.status, 429);
      assert.equal(await directRes.text(), '');

      const stalledCases: Array<{
        readonly label: string;
        readonly query: string;
        readonly expectedOpenAtMs: number | null;
        readonly expectedClosedAtMs: number | null;
      }> = [
        {
          label: 'stalled 401 Content-Length',
          query: 'status=401&mode=stalled-cl',
          expectedOpenAtMs: 14 * 60_000,
          expectedClosedAtMs: 15 * 60_000 + 1,
        },
        {
          label: 'stalled 403 chunked',
          query: 'status=403&mode=stalled-chunked',
          expectedOpenAtMs: 14 * 60_000,
          expectedClosedAtMs: 15 * 60_000 + 1,
        },
        {
          label: 'stalled 429 Content-Length',
          query: 'status=429&mode=stalled-cl',
          expectedOpenAtMs: 29 * 60_000,
          expectedClosedAtMs: 30 * 60_000 + 1,
        },
        {
          label: 'stalled 404 Content-Length',
          query: 'status=404&mode=stalled-cl',
          expectedOpenAtMs: null,
          expectedClosedAtMs: null,
        },
        {
          label: 'stalled before headers',
          query: 'mode=no-headers',
          expectedOpenAtMs: 59_000,
          expectedClosedAtMs: 60_000 + 1,
        },
      ];

      for (const tc of stalledCases) {
        let nowMs = Date.parse('2026-12-26T00:00:00Z');
        const client = createGooglePlacesPhotoClient({
          env: PLACES_ENV,
          now: () => nowMs,
          fetchImpl: ((_input, init) =>
            nodeFetch(
              `http://127.0.0.1:${port}/v1/places/x?${tc.query}`,
              init
            )) as typeof fetch,
        });

        const result = await withTimeout(
          client.fetchPlacePhotos(PLACE_ID, { count: 2, timeoutMs: 500 }),
          1_500,
          tc.label
        );
        assert.equal(result, null, `${tc.label} returns null`);
        assert.equal(client.state().spentToday, 1);

        if (tc.expectedOpenAtMs === null) {
          assert.equal(
            client.state().breakerOpen,
            false,
            `${tc.label} keeps breaker closed`
          );
        } else {
          assert.equal(
            client.state().breakerOpen,
            true,
            `${tc.label} opens breaker`
          );
          nowMs += tc.expectedOpenAtMs;
          assert.equal(
            client.state().breakerOpen,
            true,
            `${tc.label} stays open at +${tc.expectedOpenAtMs}ms`
          );
          nowMs += (tc.expectedClosedAtMs ?? 0) - tc.expectedOpenAtMs;
          assert.equal(
            client.state().breakerOpen,
            false,
            `${tc.label} closes at +${tc.expectedClosedAtMs}ms`
          );
        }
      }
    } finally {
      for (const s of activeSockets) s.destroy();
      rawServer.close();
    }
  });
});

describe('Wave 123: truncated < 256 KB 2xx and mid-stream stream_error open BREAKER_OUTAGE_MS (DOS/Rate#5041)', () => {
  it('rejects truncated < 256 KB 200 responses in createNodeFetch and opens 60s outage breaker', async () => {
    const rawServer = createNetServer((socket) => {
      socket.once('data', (buf) => {
        const firstLine = buf.toString('utf8').split('\r\n')[0] ?? '';
        const target = firstLine.split(' ')[1] ?? '/';
        const parsed = new URL(target, 'http://127.0.0.1');
        const mode = parsed.searchParams.get('mode') ?? 'cl-short';

        if (mode === 'chunked-short') {
          // Valid-looking JSON inside a chunk, but missing final 0\r\n\r\n terminator
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\nd\r\n{"photos":[]}\r\n'
          );
          socket.end();
          return;
        }

        // Valid-looking JSON, but only 13 bytes out of declared Content-Length: 200
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n{"photos":[]}'
        );
        socket.end();
      });
    });

    await new Promise<void>((resolve) =>
      rawServer.listen(0, '127.0.0.1', resolve)
    );
    const { port } = rawServer.address() as { port: number };
    const nodeFetch = createNodeFetch();

    try {
      for (const mode of ['cl-short', 'chunked-short'] as const) {
        await assert.rejects(
          () =>
            withTimeout(
              nodeFetch(`http://127.0.0.1:${port}/v1/places/x?mode=${mode}`),
              1_000,
              `direct truncated 200 (${mode})`
            ),
          Error
        );

        let nowMs = Date.parse('2026-12-26T00:00:00Z');
        const client = createGooglePlacesPhotoClient({
          env: PLACES_ENV,
          now: () => nowMs,
          fetchImpl: ((_input, init) =>
            nodeFetch(
              `http://127.0.0.1:${port}/v1/places/x?mode=${mode}`,
              init
            )) as typeof fetch,
        });

        const result = await withTimeout(
          client.fetchPlacePhotos(PLACE_ID, { count: 2 }),
          1_000,
          `client truncated 200 (${mode})`
        );
        assert.equal(result, null);
        assert.equal(client.state().spentToday, 1);
        assert.equal(client.state().breakerOpen, true);
        nowMs += 59_000;
        assert.equal(client.state().breakerOpen, true);
        nowMs += 1_001;
        assert.equal(client.state().breakerOpen, false);
      }
    } finally {
      rawServer.close();
    }
  });

  it('opens BREAKER_OUTAGE_MS on 2xx stream_error in call() while keeping breaker closed on too_large and invalid_json', async () => {
    // 1. Mid-stream reader rejection -> stream_error -> opens 60s outage breaker
    {
      let nowMs = Date.parse('2026-12-26T00:00:00Z');
      let cancelCalls = 0;
      let releaseCalls = 0;
      const client = createGooglePlacesPhotoClient({
        env: PLACES_ENV,
        now: () => nowMs,
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              getReader() {
                let step = 0;
                return {
                  async read() {
                    if (step === 0) {
                      step += 1;
                      return {
                        done: false,
                        value: new TextEncoder().encode('{"photos":['),
                      };
                    }
                    throw new Error('ECONNRESET mid-stream');
                  },
                  cancel() {
                    cancelCalls += 1;
                    return Promise.resolve();
                  },
                  releaseLock() {
                    releaseCalls += 1;
                  },
                };
              },
            },
          }) as unknown as Response) as typeof fetch,
      });

      const result = await client.fetchPlacePhotos(PLACE_ID, { count: 2 });
      assert.equal(result, null);
      assert.equal(cancelCalls, 1);
      assert.equal(releaseCalls, 1);
      assert.equal(client.state().spentToday, 1);
      assert.equal(client.state().breakerOpen, true);
      nowMs += 59_000;
      assert.equal(client.state().breakerOpen, true);
      nowMs += 1_001;
      assert.equal(client.state().breakerOpen, false);
    }

    // 2. Oversized 200 response (> 256 KB) -> too_large -> keeps breaker closed
    {
      const chunk = new Uint8Array(64 * 1024).fill(97);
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
                    return { done: false, value: chunk };
                  },
                  cancel() {
                    return Promise.resolve();
                  },
                  releaseLock() {},
                };
              },
            },
          }) as unknown as Response) as typeof fetch,
      });

      const result = await client.fetchPlacePhotos(PLACE_ID, { count: 2 });
      assert.equal(result, null);
      assert.equal(client.state().spentToday, 1);
      assert.equal(client.state().breakerOpen, false);
    }

    // 3. Invalid JSON 200 response -> invalid_json -> keeps breaker closed
    {
      const client = createGooglePlacesPhotoClient({
        env: PLACES_ENV,
        fetchImpl: (async () =>
          new Response('<html>not json</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          })) as typeof fetch,
      });

      const result = await client.fetchPlacePhotos(PLACE_ID, { count: 2 });
      assert.equal(result, null);
      assert.equal(client.state().spentToday, 1);
      assert.equal(client.state().breakerOpen, false);
    }

    assert.equal(MAX_PLACES_JSON_BYTES, 256 * 1024);
  });
});
