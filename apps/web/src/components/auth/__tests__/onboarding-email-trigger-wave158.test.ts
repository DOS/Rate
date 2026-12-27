import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_ATTEMPTED_USER_IDS,
  MAX_COOKIE_HEADER_LENGTH,
  ONBOARDING_EMAIL_FETCH_TIMEOUT_MS,
  ONBOARDING_TRIGGER_STORAGE_PREFIX,
  ONBOARDING_WELCOME_ENDPOINT,
  executeOnboardingEmailEffect,
  extractSessionUserFromEnvelope,
  getOnboardingTriggerStorageKey,
  hasSupabaseSessionCookie,
  isTerminalOnboardingResponse,
  readDocumentCookieSafe,
  readDocumentHtmlLangSafe,
  readNavigatorLanguageSafe,
  resolveClientOnboardingLocale,
  triggerOnboardingEmailOnce,
  type ClientOnboardingLocale,
  type OnboardingTriggerStorage,
  type OnboardingTriggerUser,
  type TriggerOnboardingEmailOptions,
} from '../OnboardingEmailTrigger';

const here = dirname(fileURLToPath(import.meta.url));
const componentSourcePath = join(here, '..', 'OnboardingEmailTrigger.tsx');

const VALID_USER_ID = '11111111-2222-4333-8444-555555555555';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const VALID_EMAIL = 'buyer@example.com';
const VALID_CONFIRMED_AT = '2026-12-27T00:00:00.000Z';

function createValidUser(
  overrides?: Partial<OnboardingTriggerUser>
): OnboardingTriggerUser {
  return {
    id: VALID_USER_ID,
    email: VALID_EMAIL,
    email_confirmed_at: VALID_CONFIRMED_AT,
    ...(overrides ?? {}),
  };
}

function createMemoryStorage(): OnboardingTriggerStorage & {
  dump: () => Record<string, string>;
} {
  const map = new Map<string, string>();
  return {
    getItem(key) {
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTrackedResponse(options: {
  status?: number;
  type?: string;
  onCancel?: () => void;
  throwOnCancel?: boolean;
}): Response {
  const res: Record<string, unknown> = {
    status: options.status ?? 200,
    body: {
      cancel: () => {
        options.onCancel?.();
        if (options.throwOnCancel) {
          throw new Error('cancel boom');
        }
        return Promise.resolve();
      },
    },
  };
  if (options.type !== undefined) {
    res.type = options.type;
  }
  return res as unknown as Response;
}

function makeUuid(index: number): string {
  const suffix = index.toString(16).padStart(12, '0');
  return `11111111-2222-4333-8444-${suffix}`;
}

describe('OnboardingEmailTrigger Wave 158 constants and source invariants (DOS/Rate#5508)', () => {
  it('exports expected constants and preserves legacy storage key prefix and endpoint', () => {
    assert.equal(ONBOARDING_EMAIL_FETCH_TIMEOUT_MS, 10_000);
    assert.equal(MAX_ATTEMPTED_USER_IDS, 256);
    assert.equal(MAX_COOKIE_HEADER_LENGTH, 16_384);
    assert.equal(
      ONBOARDING_TRIGGER_STORAGE_PREFIX,
      'rate:onboarding-welcome:v1:'
    );
    assert.equal(
      ONBOARDING_WELCOME_ENDPOINT,
      '/api/v1/rate/onboarding/welcome'
    );
  });

  it('uses cancelUnreadResponseBody, redirect: error, keepalive, timeout cleanup, and unmount abort in source', () => {
    const source = readFileSync(componentSourcePath, 'utf8');
    assert.match(source, /\bcancelUnreadResponseBody\s*\(/);
    assert.doesNotMatch(source, /\bbody\s*\?\.\s*cancel\b/);
    assert.match(source, /\bredirect\s*:\s*['"]error['"]/);
    assert.match(source, /\bmethod\s*:\s*['"]POST['"]/);
    assert.match(source, /\bcredentials\s*:\s*['"]same-origin['"]/);
    assert.match(source, /\bkeepalive\s*:\s*true\b/);
    assert.match(source, /\bclearTimeout\s*\(/);
    assert.match(source, /abortController\?\.\s*abort\s*\(\s*\)/);
  });
});

describe('OnboardingEmailTrigger Wave 158 timeout, abort, and unread body cleanup (DOS/Rate#5508)', () => {
  it('aborts hung fetch on bounded timeout, cancels late response body, rolls back dedup, and allows retry', async () => {
    const storage = createMemoryStorage();
    const memoryCache = new Set<string>();
    const deferred = createDeferred<Response>();
    let observedSignal: AbortSignal | null | undefined;
    let lateCancelCount = 0;

    const first = await triggerOnboardingEmailOnce({
      user: createValidUser(),
      locale: 'en',
      storage,
      memoryCache,
      timeoutMs: 25,
      fetchImpl: async (_url, init) => {
        observedSignal = init?.signal;
        return deferred.promise;
      },
    });

    assert.equal(first, 'triggered');
    assert.ok(observedSignal, 'fetch must receive an AbortSignal');
    assert.equal(observedSignal.aborted, true);
    assert.equal(memoryCache.has(VALID_USER_ID), false);
    assert.deepEqual(storage.dump(), {});

    // Late response after timeout still cancels its unread body
    deferred.resolve(
      createTrackedResponse({
        status: 200,
        onCancel: () => {
          lateCancelCount += 1;
        },
      })
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateCancelCount, 1);

    // Retry after timeout succeeds and persists terminal state
    let retryCancelCount = 0;
    const second = await triggerOnboardingEmailOnce({
      user: createValidUser(),
      locale: 'en',
      storage,
      memoryCache,
      fetchImpl: async () =>
        createTrackedResponse({
          status: 200,
          onCancel: () => {
            retryCancelCount += 1;
          },
        }),
    });

    assert.equal(second, 'triggered');
    assert.equal(retryCancelCount, 1);
    assert.equal(memoryCache.has(VALID_USER_ID), true);
    assert.deepEqual(storage.dump(), {
      [getOnboardingTriggerStorageKey(VALID_USER_ID)]: '1',
    });
  });

  it('aborts in-flight fetch when external signal aborts (unmount) without persisting and skips when pre-aborted', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortedCalls = 0;
    const skipped = await triggerOnboardingEmailOnce({
      user: createValidUser(),
      locale: 'vi',
      memoryCache: new Set<string>(),
      signal: preAborted.signal,
      fetchImpl: async () => {
        preAbortedCalls += 1;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(skipped, 'skipped');
    assert.equal(preAbortedCalls, 0);

    const mountController = new AbortController();
    const storage = createMemoryStorage();
    const memoryCache = new Set<string>();
    let fetchSignal: AbortSignal | null | undefined;
    const deferred = createDeferred<Response>();

    const inFlight = triggerOnboardingEmailOnce({
      user: createValidUser(),
      locale: 'cs',
      storage,
      memoryCache,
      signal: mountController.signal,
      fetchImpl: async (_url, init) => {
        fetchSignal = init?.signal;
        return deferred.promise;
      },
    });

    await new Promise((r) => setTimeout(r, 5));
    mountController.abort();

    const result = await inFlight;
    assert.equal(result, 'triggered');
    assert.equal(fetchSignal?.aborted, true);
    assert.equal(memoryCache.size, 0);
    assert.deepEqual(storage.dump(), {});

    // Late rejection after abort must not cause an unhandled rejection
    deferred.reject(new DOMException('Aborted', 'AbortError'));
    await new Promise((r) => setTimeout(r, 10));
  });

  it('cancels unread body on every returned response and survives throwing body.cancel()', async () => {
    const statuses = [200, 204, 205, 400, 408, 429, 500, 503];
    for (const status of statuses) {
      let cancelCount = 0;
      const result = await triggerOnboardingEmailOnce({
        user: createValidUser(),
        locale: 'vi',
        memoryCache: new Set<string>(),
        storage: createMemoryStorage(),
        fetchImpl: async () =>
          createTrackedResponse({
            status,
            onCancel: () => {
              cancelCount += 1;
            },
            throwOnCancel: status === 500,
          }),
      });
      assert.equal(result, 'triggered');
      assert.equal(cancelCount, 1, `status ${status} must cancel unread body`);
    }
  });
});

describe('OnboardingEmailTrigger Wave 158 concurrent in-flight dedup and terminal vs retryable rollback (DOS/Rate#5508)', () => {
  it('deduplicates concurrent in-flight attempts for the same user (case-insensitive) and releases in-flight in finally', async () => {
    const storage = createMemoryStorage();
    const memoryCache = new Set<string>();
    const deferred = createDeferred<Response>();
    let fetchCalls = 0;

    const p1 = triggerOnboardingEmailOnce({
      user: createValidUser({ id: VALID_USER_ID.toUpperCase() }),
      locale: 'en',
      storage,
      memoryCache,
      fetchImpl: async () => {
        fetchCalls += 1;
        return deferred.promise;
      },
    });

    // Concurrent second call with lowercase UUID must skip while first is in flight
    const p2 = triggerOnboardingEmailOnce({
      user: createValidUser({ id: VALID_USER_ID }),
      locale: 'en',
      storage,
      memoryCache,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      },
    });

    assert.equal(await p2, 'skipped');
    assert.equal(fetchCalls, 1);

    // Resolve first call with retryable 503: must NOT persist and must release inFlight
    deferred.resolve(new Response('unavailable', { status: 503 }));
    assert.equal(await p1, 'triggered');
    assert.equal(memoryCache.has(VALID_USER_ID), false);
    assert.deepEqual(storage.dump(), {});

    // Subsequent call after 503 completes can retry and succeed
    const p3 = await triggerOnboardingEmailOnce({
      user: createValidUser(),
      locale: 'en',
      storage,
      memoryCache,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    assert.equal(p3, 'triggered');
    assert.equal(fetchCalls, 2);
    assert.equal(memoryCache.has(VALID_USER_ID), true);
  });

  it('classifies terminal vs retryable responses strictly', () => {
    for (const status of [200, 201, 202, 206, 400, 401, 403, 404, 409, 422]) {
      assert.equal(
        isTerminalOnboardingResponse({ status, type: 'default' }),
        true,
        `status ${status} should be terminal`
      );
    }

    for (const status of [
      0, 100, 204, 205, 301, 302, 408, 429, 500, 502, 503, 504,
    ]) {
      assert.equal(
        isTerminalOnboardingResponse({ status, type: 'default' }),
        false,
        `status ${status} should be retryable`
      );
    }

    assert.equal(
      isTerminalOnboardingResponse({ status: 200, type: 'opaque' }),
      false
    );
    assert.equal(
      isTerminalOnboardingResponse({ status: 200, type: 'opaqueredirect' }),
      false
    );
    assert.equal(
      isTerminalOnboardingResponse({ status: 200, type: 'error' }),
      false
    );
    assert.equal(isTerminalOnboardingResponse(null), false);
    assert.equal(isTerminalOnboardingResponse(undefined), false);
    assert.equal(
      isTerminalOnboardingResponse({
        get status() {
          throw new Error('boom');
        },
      }),
      false
    );
    assert.equal(
      isTerminalOnboardingResponse({
        status: 200,
        get type() {
          throw new Error('boom');
        },
      }),
      false
    );
  });

  it('persists on terminal 2xx/4xx and rolls back (does not persist) on 5xx, 408, 429, 204, 205, opaque, and throws', async () => {
    const retryableCases: Array<{
      label: string;
      fetchImpl: typeof fetch;
    }> = [
      {
        label: '204 No Content',
        fetchImpl: async () => createTrackedResponse({ status: 204 }),
      },
      {
        label: '205 Reset Content',
        fetchImpl: async () => createTrackedResponse({ status: 205 }),
      },
      {
        label: '408 Request Timeout',
        fetchImpl: async () => createTrackedResponse({ status: 408 }),
      },
      {
        label: '429 Too Many Requests',
        fetchImpl: async () => createTrackedResponse({ status: 429 }),
      },
      {
        label: '500 Internal Server Error',
        fetchImpl: async () => createTrackedResponse({ status: 500 }),
      },
      {
        label: '503 Service Unavailable',
        fetchImpl: async () => createTrackedResponse({ status: 503 }),
      },
      {
        label: 'opaque response',
        fetchImpl: async () =>
          createTrackedResponse({ status: 0, type: 'opaque' }),
      },
      {
        label: 'async network throw',
        fetchImpl: async () => {
          throw new TypeError('Failed to fetch');
        },
      },
      {
        label: 'sync fetch throw',
        fetchImpl: (() => {
          throw new Error('sync boom');
        }) as unknown as typeof fetch,
      },
    ];

    for (const tc of retryableCases) {
      const storage = createMemoryStorage();
      const memoryCache = new Set<string>();
      const res = await triggerOnboardingEmailOnce({
        user: createValidUser(),
        locale: 'vi',
        storage,
        memoryCache,
        fetchImpl: tc.fetchImpl,
      });
      assert.equal(res, 'triggered', `${tc.label} must return triggered`);
      assert.equal(
        memoryCache.size,
        0,
        `${tc.label} must not persist in memoryCache`
      );
      assert.deepEqual(
        storage.dump(),
        {},
        `${tc.label} must not persist in storage`
      );
    }

    for (const terminalStatus of [200, 201, 400, 401, 403, 404, 422]) {
      const storage = createMemoryStorage();
      const memoryCache = new Set<string>();
      const res = await triggerOnboardingEmailOnce({
        user: createValidUser(),
        locale: 'vi',
        storage,
        memoryCache,
        fetchImpl: async () =>
          createTrackedResponse({ status: terminalStatus, type: 'basic' }),
      });
      assert.equal(res, 'triggered');
      assert.equal(
        memoryCache.has(VALID_USER_ID),
        true,
        `status ${terminalStatus} must persist in memoryCache`
      );
      assert.equal(
        storage.getItem(getOnboardingTriggerStorageKey(VALID_USER_ID)),
        '1',
        `status ${terminalStatus} must persist in storage`
      );
    }
  });
});

describe('OnboardingEmailTrigger Wave 158 UUID normalization, bounded FIFO cache, and runtime sanitization (DOS/Rate#5508)', () => {
  it('normalizes uppercase/padded UUIDs to lowercase and rejects nil UUID', async () => {
    const storage = createMemoryStorage();
    const memoryCache = new Set<string>();
    const upperId = '  AABBCCDD-1122-4333-8444-555555555555  ';
    const lowerId = 'aabbccdd-1122-4333-8444-555555555555';

    assert.equal(
      getOnboardingTriggerStorageKey(upperId),
      `${ONBOARDING_TRIGGER_STORAGE_PREFIX}${lowerId}`
    );

    let fetchCalls = 0;
    const first = await triggerOnboardingEmailOnce({
      user: createValidUser({ id: upperId }),
      locale: 'en',
      storage,
      memoryCache,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(first, 'triggered');
    assert.equal(fetchCalls, 1);
    assert.equal(memoryCache.has(lowerId), true);
    assert.equal(storage.getItem(getOnboardingTriggerStorageKey(lowerId)), '1');

    // Second call with lowercase form deduplicates
    const second = await triggerOnboardingEmailOnce({
      user: createValidUser({ id: lowerId }),
      locale: 'en',
      storage,
      memoryCache,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(second, 'skipped');
    assert.equal(fetchCalls, 1);

    // Nil UUID is rejected
    const nilRes = await triggerOnboardingEmailOnce({
      user: createValidUser({ id: NIL_UUID }),
      locale: 'en',
      storage,
      memoryCache,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(nilRes, 'skipped');
    assert.equal(fetchCalls, 1);
  });

  it('caps memoryCache at 256 entries with FIFO eviction', async () => {
    const memoryCache = new Set<string>();
    let fetchCalls = 0;

    for (let i = 1; i <= MAX_ATTEMPTED_USER_IDS + 5; i += 1) {
      const id = makeUuid(i);
      const res = await triggerOnboardingEmailOnce({
        user: createValidUser({ id }),
        locale: 'vi',
        memoryCache,
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response('{}', { status: 200 });
        },
      });
      assert.equal(res, 'triggered');
    }

    assert.equal(fetchCalls, MAX_ATTEMPTED_USER_IDS + 5);
    assert.equal(memoryCache.size, MAX_ATTEMPTED_USER_IDS);
    for (let i = 1; i <= 5; i += 1) {
      assert.equal(
        memoryCache.has(makeUuid(i)),
        false,
        `oldest entry #${i} must be evicted`
      );
    }
    assert.equal(memoryCache.has(makeUuid(6)), true);
    assert.equal(memoryCache.has(makeUuid(MAX_ATTEMPTED_USER_IDS + 5)), true);
  });

  it('sanitizes options.locale at runtime to vi/en/cs with vi fallback', async () => {
    const cases: Array<[unknown, ClientOnboardingLocale]> = [
      ['en', 'en'],
      ['EN-US', 'en'],
      ['cs_CZ', 'cs'],
      ['vi-VN', 'vi'],
      ['fr-FR', 'vi'],
      ['en\r\n', 'vi'],
      ['en\uD800', 'vi'],
      ['en-US; evil=1', 'vi'],
      ['', 'vi'],
      [null, 'vi'],
      [undefined, 'vi'],
      [42, 'vi'],
      [{}, 'vi'],
    ];

    for (const [rawLocale, expected] of cases) {
      const sentBodies: unknown[] = [];
      const res = await triggerOnboardingEmailOnce({
        user: createValidUser(),
        locale: rawLocale as ClientOnboardingLocale,
        memoryCache: new Set<string>(),
        fetchImpl: async (_url, init) => {
          sentBodies.push(JSON.parse(String(init?.body)));
          return new Response('{}', { status: 200 });
        },
      });
      assert.equal(res, 'triggered');
      assert.deepEqual(sentBodies, [{ locale: expected }]);
    }
  });

  it('rejects hostile options, hostile user objects, inherited prototype props, and bad email/confirmedAt strings', async () => {
    let fetchCalls = 0;
    const countingFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    };

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    const throwingUserGetter = {};
    Object.defineProperty(throwingUserGetter, 'user', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });

    const inheritedOptions = Object.create({
      user: createValidUser(),
      locale: 'en',
    });

    const ownProtoOptions = JSON.parse(
      '{"__proto__":{"polluted":true},"locale":"en"}'
    ) as Record<string, unknown>;
    ownProtoOptions.user = createValidUser();

    const hostileOptionInputs: unknown[] = [
      null,
      undefined,
      'options',
      42,
      [],
      revoked.proxy,
      throwingUserGetter,
      inheritedOptions,
      ownProtoOptions,
      {
        user: createValidUser(),
        locale: 'en',
        memoryCache: Object.create(Set.prototype),
        fetchImpl: countingFetch,
      },
      {
        user: createValidUser(),
        locale: 'en',
        fetchImpl: 'not-a-function',
      },
    ];

    for (const badOptions of hostileOptionInputs) {
      const res = await triggerOnboardingEmailOnce(
        badOptions as TriggerOnboardingEmailOptions
      );
      assert.equal(res, 'skipped');
    }

    const inheritedUser = Object.create(createValidUser());
    const throwingEmailUser: Record<string, unknown> = {
      id: VALID_USER_ID,
      email_confirmed_at: VALID_CONFIRMED_AT,
    };
    Object.defineProperty(throwingEmailUser, 'email', {
      enumerable: true,
      get() {
        throw new Error('email getter boom');
      },
    });

    const badUsers: unknown[] = [
      null,
      undefined,
      [],
      inheritedUser,
      throwingEmailUser,
      createValidUser({ id: `${VALID_USER_ID}\n` }),
      createValidUser({ id: `${VALID_USER_ID}\uD800` }),
      createValidUser({ email: '' }),
      createValidUser({ email: '   ' }),
      createValidUser({ email: 'buyer\0@example.com' }),
      createValidUser({ email: 'buyer\r\n@example.com' }),
      createValidUser({ email: 'buyer\uD800@example.com' }),
      createValidUser({ email: `${'a'.repeat(250)}@example.com` }),
      createValidUser({ email_confirmed_at: '' }),
      createValidUser({ email_confirmed_at: '2026-12-27\n' }),
      createValidUser({ email_confirmed_at: '2026-12-27\uDC00' }),
      createValidUser({ email_confirmed_at: 'x'.repeat(65) }),
    ];

    for (const badUser of badUsers) {
      const res = await triggerOnboardingEmailOnce({
        user: badUser as TriggerOnboardingEmailOptions['user'],
        locale: 'vi',
        memoryCache: new Set<string>(),
        fetchImpl: countingFetch,
      });
      assert.equal(res, 'skipped');
    }

    // Prototype pollution for email_confirmed_at must not bypass own-property guard
    const proto = Object.prototype as Record<string, unknown>;
    proto.email_confirmed_at = VALID_CONFIRMED_AT;
    try {
      const res = await triggerOnboardingEmailOnce({
        user: { id: VALID_USER_ID, email: VALID_EMAIL },
        locale: 'vi',
        memoryCache: new Set<string>(),
        fetchImpl: countingFetch,
      });
      assert.equal(res, 'skipped');
    } finally {
      delete proto.email_confirmed_at;
    }

    assert.equal(fetchCalls, 0);
  });
});

describe('OnboardingEmailTrigger Wave 158 cookie bounds, DOM guards, and getSession envelope validation (DOS/Rate#5508)', () => {
  it('bounds cookieHeader scans to 16_384 chars and rejects NULs, CRLF, and lone surrogates', () => {
    const authCookie = 'sb-gulptwduchsjcsbndmua-auth-token=abc';
    const prefix = `pad=${'a'.repeat(MAX_COOKIE_HEADER_LENGTH - authCookie.length - 6)}; `;
    const exactLimit = `${prefix}${authCookie}`;
    assert.equal(exactLimit.length, MAX_COOKIE_HEADER_LENGTH);
    assert.equal(hasSupabaseSessionCookie(exactLimit), true);

    const oversized = `a${exactLimit}`;
    assert.equal(oversized.length, MAX_COOKIE_HEADER_LENGTH + 1);
    assert.equal(hasSupabaseSessionCookie(oversized), false);

    assert.equal(hasSupabaseSessionCookie(`${authCookie}\0`), false);
    assert.equal(hasSupabaseSessionCookie(`${authCookie}\r\n`), false);
    assert.equal(hasSupabaseSessionCookie(`${authCookie}\uD800`), false);
    assert.equal(hasSupabaseSessionCookie(`${authCookie}\uDC00`), false);
    // Valid surrogate pair (emoji) in another cookie does not trigger false positive
    assert.equal(hasSupabaseSessionCookie(`note=😀; ${authCookie}`), true);
  });

  it('guards resolveClientOnboardingLocale against oversized/hostile cookies and throwing getters', () => {
    const oversizedLocaleCookie = `NEXT_LOCALE=en; pad=${'a'.repeat(MAX_COOKIE_HEADER_LENGTH)}`;
    assert.equal(
      resolveClientOnboardingLocale({
        cookieHeader: oversizedLocaleCookie,
        htmlLang: 'cs-CZ',
        navigatorLanguage: 'en-US',
      }),
      'cs'
    );

    assert.equal(
      resolveClientOnboardingLocale({
        cookieHeader: 'NEXT_LOCALE=en\0',
        htmlLang: 'cs',
      }),
      'cs'
    );

    assert.equal(
      resolveClientOnboardingLocale({
        cookieHeader: `NEXT_LOCALE=${'e'.repeat(100)}`,
        htmlLang: 'en-GB',
      }),
      'en'
    );

    const throwingInput: Record<string, unknown> = { htmlLang: 'en-US' };
    Object.defineProperty(throwingInput, 'cookieHeader', {
      enumerable: true,
      get() {
        throw new Error('cookie boom');
      },
    });
    assert.equal(
      resolveClientOnboardingLocale(
        throwingInput as Parameters<typeof resolveClientOnboardingLocale>[0]
      ),
      'en'
    );

    assert.equal(
      resolveClientOnboardingLocale(
        Object.create({ cookieHeader: 'NEXT_LOCALE=en' })
      ),
      'vi'
    );
    assert.equal(
      resolveClientOnboardingLocale(null as unknown as undefined),
      'vi'
    );
  });

  it('guards document.cookie, document.documentElement.lang, and navigator.language reads inside try/catch', () => {
    assert.equal(
      readDocumentCookieSafe({
        get cookie() {
          throw new Error('SecurityError');
        },
      }),
      ''
    );
    assert.equal(
      readDocumentCookieSafe({
        cookie: 'a'.repeat(MAX_COOKIE_HEADER_LENGTH + 1),
      }),
      ''
    );
    assert.equal(
      readDocumentCookieSafe({ cookie: 'NEXT_LOCALE=en' }),
      'NEXT_LOCALE=en'
    );

    assert.equal(
      readDocumentHtmlLangSafe({
        get documentElement(): never {
          throw new Error('DOM boom');
        },
      }),
      null
    );
    assert.equal(
      readDocumentHtmlLangSafe({
        documentElement: {
          get lang() {
            throw new Error('lang boom');
          },
        },
      }),
      null
    );
    assert.equal(
      readDocumentHtmlLangSafe({ documentElement: { lang: 'cs-CZ' } }),
      'cs-CZ'
    );

    assert.equal(
      readNavigatorLanguageSafe({
        get language() {
          throw new Error('nav boom');
        },
      }),
      null
    );
    assert.equal(readNavigatorLanguageSafe({ language: 'en-US' }), 'en-US');
  });

  it('validates supabase.auth.getSession() envelopes strictly and rejects hostile shapes', () => {
    const validEnvelope = {
      data: {
        session: {
          user: createValidUser(),
        },
      },
      error: null,
    };
    assert.deepEqual(extractSessionUserFromEnvelope(validEnvelope), {
      id: VALID_USER_ID,
      email: VALID_EMAIL,
      email_confirmed_at: VALID_CONFIRMED_AT,
    });

    const throwingErrorEnvelope: Record<string, unknown> = {
      data: { session: { user: createValidUser() } },
    };
    Object.defineProperty(throwingErrorEnvelope, 'error', {
      enumerable: true,
      get() {
        throw new Error('error getter boom');
      },
    });

    const hostileEnvelopes: unknown[] = [
      null,
      undefined,
      [],
      'session',
      {
        error: new Error('auth failed'),
        data: { session: { user: createValidUser() } },
      },
      throwingErrorEnvelope,
      { data: null, error: null },
      { data: [], error: null },
      { data: { session: null }, error: null },
      {
        data: { session: Object.create({ user: createValidUser() }) },
        error: null,
      },
      {
        data: { session: { user: Object.create(createValidUser()) } },
        error: null,
      },
      JSON.parse(
        '{"__proto__":{"polluted":true},"data":{"session":{"user":{}}},"error":null}'
      ),
    ];

    for (const bad of hostileEnvelopes) {
      assert.equal(extractSessionUserFromEnvelope(bad), null);
    }
  });

  it('executes effect safely across throwing DOM readers, hostile supabase clients, and mid-session abort', async () => {
    // Throwing DOM/storage callbacks fail softly and still trigger with fallback locale
    const sentBodies: unknown[] = [];
    const memoryCache = new Set<string>();
    const okResult = await executeOnboardingEmailEffect(null, {
      loadSupabase: async () => ({
        auth: {
          getSession: async () => ({
            data: { session: { user: createValidUser() } },
            error: null,
          }),
        },
      }),
      readCookie: () => {
        throw new Error('SecurityError');
      },
      readHtmlLang: () => 'en-GB',
      readNavigatorLanguage: () => {
        throw new Error('nav error');
      },
      readStorage: () => {
        throw new Error('storage error');
      },
      memoryCache,
      fetchImpl: async (_url, init) => {
        sentBodies.push(JSON.parse(String(init?.body)));
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(okResult, 'triggered');
    assert.deepEqual(sentBodies, [{ locale: 'en' }]);

    // Aborting while getSession() is pending skips fetch completely
    const controller = new AbortController();
    const pendingSession = createDeferred<unknown>();
    let fetchAfterAbortCalls = 0;

    const effectPromise = executeOnboardingEmailEffect(controller.signal, {
      loadSupabase: async () => ({
        auth: {
          getSession: () => pendingSession.promise,
        },
      }),
      memoryCache: new Set<string>(),
      fetchImpl: async () => {
        fetchAfterAbortCalls += 1;
        return new Response('{}', { status: 200 });
      },
    });

    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    pendingSession.resolve({
      data: { session: { user: createValidUser() } },
      error: null,
    });

    assert.equal(await effectPromise, 'skipped');
    assert.equal(fetchAfterAbortCalls, 0);

    // Hostile supabase client with throwing auth getter fails closed
    const brokenClientResult = await executeOnboardingEmailEffect(null, {
      loadSupabase: async () => ({
        get auth() {
          throw new Error('auth getter boom');
        },
      }),
      memoryCache: new Set<string>(),
      fetchImpl: async () => {
        fetchAfterAbortCalls += 1;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(brokenClientResult, 'skipped');
    assert.equal(fetchAfterAbortCalls, 0);
  });
});
