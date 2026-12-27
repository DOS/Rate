import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createBrowserClient } from '@supabase/ssr';
import {
  AUTH_REQUEST_TIMEOUT_MS,
  buildAuthEmailRedirectUrl,
  buildAuthForgotPasswordRedirectUrl,
  executeAuthPortalSubmission,
  executeSendOtpRequest,
  invalidateAuthPortalRequests,
  isAuthRequestTimeoutError,
  parseSupabaseAuthEnvelope,
  withAuthRequestTimeout,
  type AuthPortalCopyMessages,
  type AuthPortalRequestRefs,
  type AuthPortalSupabaseClient,
} from '../RateAuthPortal';

const portalSrc = readFileSync(
  new URL('../RateAuthPortal.tsx', import.meta.url),
  'utf8'
);

const TEST_COPY: AuthPortalCopyMessages = {
  errPasswordMismatch: 'Passwords do not match',
  errPasswordShort: 'Password is too short',
  errInvalidCredentials: 'Invalid credentials',
  errGeneric: 'Something went wrong',
  okLogin: 'Logged in',
  okRegister: 'Registered',
  okResetSent: 'Reset link sent',
  okOtpSent: 'OTP sent',
  okOtpVerified: 'OTP verified',
};

const VALID_SESSION = {
  access_token: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
  token_type: 'bearer',
};

function createRefs(): AuthPortalRequestRefs {
  return {
    mountedRef: { current: true },
    inFlightRef: { current: false },
    requestSeqRef: { current: 0 },
    activeControllerRef: { current: null },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createCallbacksSpy() {
  const loadingHistory: boolean[] = [];
  const errors: Array<string | null> = [];
  const successes: Array<string | null> = [];
  const navigations: Array<{ target: string; refreshAfter: boolean }> = [];

  return {
    loadingHistory,
    errors,
    successes,
    navigations,
    callbacks: {
      setLoading: (loading: boolean) => {
        loadingHistory.push(loading);
      },
      setErrorMessage: (message: string | null) => {
        errors.push(message);
      },
      setSuccessMessage: (message: string | null) => {
        successes.push(message);
      },
      navigateAfterAuth: (target: string, refreshAfter: boolean) => {
        navigations.push({ target, refreshAfter });
      },
    },
  };
}

function createStubSupabase(
  overrides: Partial<AuthPortalSupabaseClient['auth']> = {}
): AuthPortalSupabaseClient {
  return {
    auth: {
      signInWithPassword: async () => ({
        data: { session: VALID_SESSION },
        error: null,
      }),
      signUp: async () => ({
        data: { session: null },
        error: null,
      }),
      resetPasswordForEmail: async () => ({
        data: {},
        error: null,
      }),
      signInWithOtp: async () => ({
        data: { user: null, session: null },
        error: null,
      }),
      verifyOtp: async () => ({
        data: { session: VALID_SESSION },
        error: null,
      }),
      ...overrides,
    },
  };
}

function createRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Wave 157 withAuthRequestTimeout & timer cleanup (DOS/Rate#5494)', () => {
  it('exports AUTH_REQUEST_TIMEOUT_MS and clears timeout on resolve, reject, sync throw, and expiry', async () => {
    assert.equal(AUTH_REQUEST_TIMEOUT_MS, 15_000);

    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let activeTimers = 0;
    let clearCalls = 0;

    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      activeTimers += 1;
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout;

    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      clearCalls += 1;
      activeTimers = Math.max(0, activeTimers - 1);
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const ok = await withAuthRequestTimeout(async () => 'done', 200);
      assert.equal(ok, 'done');
      assert.equal(activeTimers, 0);
      assert.equal(clearCalls, 1);

      await assert.rejects(
        () =>
          withAuthRequestTimeout(async () => {
            throw new Error('network down');
          }, 200),
        /network down/
      );
      assert.equal(activeTimers, 0);
      assert.equal(clearCalls, 2);

      await assert.rejects(
        () =>
          withAuthRequestTimeout(() => {
            throw new Error('sync boom');
          }, 200),
        /sync boom/
      );
      assert.equal(activeTimers, 0);
      assert.equal(clearCalls, 3);

      // Timeout case: also verify late rejection does not cause unhandled rejection.
      const deferred = createDeferred<string>();
      await assert.rejects(
        () => withAuthRequestTimeout(() => deferred.promise, 15),
        (err: unknown) => isAuthRequestTimeoutError(err)
      );
      assert.equal(activeTimers, 0);
      assert.equal(clearCalls, 4);

      deferred.reject(new Error('late rejection after timeout'));
      await new Promise((r) => origSetTimeout(r, 10));
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('falls back to AUTH_REQUEST_TIMEOUT_MS on invalid or overflowing timeoutMs values', async () => {
    const seenDelays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;

    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      seenDelays.push(Number(ms));
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout;

    try {
      for (const badMs of [
        0,
        -10,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER,
      ]) {
        const res = await withAuthRequestTimeout(Promise.resolve('ok'), badMs);
        assert.equal(res, 'ok');
      }
      assert.deepEqual(seenDelays, [
        AUTH_REQUEST_TIMEOUT_MS,
        AUTH_REQUEST_TIMEOUT_MS,
        AUTH_REQUEST_TIMEOUT_MS,
        AUTH_REQUEST_TIMEOUT_MS,
        AUTH_REQUEST_TIMEOUT_MS,
      ]);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

describe('Wave 157 parseSupabaseAuthEnvelope fail-closed validation (DOS/Rate#5494)', () => {
  it('rejects null, primitives, non-plain objects, empty objects, and revoked Proxies', () => {
    class CustomEnvelope {
      data = { session: VALID_SESSION };
      error = null;
    }

    const throwingProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proto trap');
        },
      }
    );

    const invalidEnvelopes: unknown[] = [
      null,
      undefined,
      'ok',
      42,
      true,
      [],
      new Date(),
      new Map(),
      new Error('err'),
      new CustomEnvelope(),
      {},
      Object.create({ data: { session: VALID_SESSION }, error: null }),
      createRevokedProxy({ data: { session: VALID_SESSION }, error: null }),
      throwingProtoProxy,
    ];

    for (const candidate of invalidEnvelopes) {
      const parsed = parseSupabaseAuthEnvelope(candidate);
      assert.equal(parsed.ok, false, `expected invalid envelope to fail`);
    }
  });

  it('rejects own __proto__, throwing getters, and write-only accessors on envelope, data, error, and data.session', () => {
    const ownProtoEnvelope = JSON.parse(
      '{"__proto__":{"polluted":true},"data":{"session":{"access_token":"tok"}},"error":null}'
    ) as unknown;
    const ownProtoData = {
      data: JSON.parse(
        '{"__proto__":{"polluted":true},"session":{"access_token":"tok"}}'
      ),
      error: null,
    };
    const ownProtoSession = {
      data: {
        session: JSON.parse(
          '{"__proto__":{"polluted":true},"access_token":"tok"}'
        ),
      },
      error: null,
    };
    const ownProtoError = {
      data: null,
      error: JSON.parse('{"__proto__":{"polluted":true},"message":"x"}'),
    };

    const throwingData: Record<string, unknown> = { error: null };
    Object.defineProperty(throwingData, 'data', {
      enumerable: true,
      get() {
        throw new Error('throwing data getter');
      },
    });

    const throwingError: Record<string, unknown> = { data: {} };
    Object.defineProperty(throwingError, 'error', {
      enumerable: true,
      get() {
        throw new Error('throwing error getter');
      },
    });

    const throwingSessionData: Record<string, unknown> = {};
    Object.defineProperty(throwingSessionData, 'session', {
      enumerable: true,
      get() {
        throw new Error('throwing session getter');
      },
    });

    const throwingTokenSession: Record<string, unknown> = {};
    Object.defineProperty(throwingTokenSession, 'access_token', {
      enumerable: true,
      get() {
        throw new Error('throwing access_token getter');
      },
    });

    const writeOnlyData: Record<string, unknown> = { error: null };
    Object.defineProperty(writeOnlyData, 'data', {
      enumerable: true,
      set() {},
    });

    const writeOnlyError: Record<string, unknown> = { data: {} };
    Object.defineProperty(writeOnlyError, 'error', {
      enumerable: true,
      set() {},
    });

    const writeOnlySessionData: Record<string, unknown> = {};
    Object.defineProperty(writeOnlySessionData, 'session', {
      enumerable: true,
      set() {},
    });

    const writeOnlyTokenSession: Record<string, unknown> = {};
    Object.defineProperty(writeOnlyTokenSession, 'access_token', {
      enumerable: true,
      set() {},
    });

    const hostileEnvelopes: unknown[] = [
      ownProtoEnvelope,
      ownProtoData,
      ownProtoSession,
      ownProtoError,
      throwingData,
      throwingError,
      { data: throwingSessionData, error: null },
      { data: throwingSessionData, error: { message: 'masked error' } },
      { data: { session: throwingTokenSession }, error: null },
      writeOnlyData,
      writeOnlyError,
      { data: writeOnlySessionData, error: null },
      { data: { session: writeOnlyTokenSession }, error: null },
      { data: null, error: createRevokedProxy({ message: 'x' }) },
    ];

    for (const hostile of hostileEnvelopes) {
      const parsed = parseSupabaseAuthEnvelope(hostile);
      assert.equal(parsed.ok, false);
      if (!parsed.ok) {
        assert.equal(parsed.reason, 'hostile_property');
      }
    }
  });

  it('rejects malformed data, falsy non-null error, and invalid session shapes while accepting valid envelopes', () => {
    for (const bad of [
      { data: null, error: null },
      { error: null },
      { data: [], error: null },
      { data: 'bad', error: null },
      { data: new Date(), error: null },
      { data: { session: VALID_SESSION }, error: false },
      { data: { session: VALID_SESSION }, error: 0 },
      { data: { session: VALID_SESSION }, error: '' },
      { data: { session: VALID_SESSION }, error: '   ' },
      { data: null, error: '' },
      { data: null, error: '   ' },
      { data: { session: 'not-object' }, error: null },
      { data: { session: 123 }, error: null },
      { data: { session: [] }, error: null },
      { data: { session: new Date() }, error: null },
      { data: { session: {} }, error: null },
      { data: { session: { access_token: '' } }, error: null },
      { data: { session: { access_token: '   ' } }, error: null },
      { data: { session: { access_token: 'tok\r\n' } }, error: null },
      { data: { session: { access_token: 'tok\uD800' } }, error: null },
    ]) {
      assert.equal(parseSupabaseAuthEnvelope(bad).ok, false);
    }

    const okWithSession = parseSupabaseAuthEnvelope({
      data: { session: VALID_SESSION },
      error: null,
    });
    assert.equal(okWithSession.ok, true);
    if (okWithSession.ok) {
      assert.equal(okWithSession.error, null);
      assert.equal(okWithSession.hasSession, true);
      assert.deepEqual(okWithSession.session, VALID_SESSION);
    }

    const okNoSession = parseSupabaseAuthEnvelope({
      data: { user: null, session: null },
      error: null,
    });
    assert.deepEqual(okNoSession, {
      ok: true,
      error: null,
      hasSession: false,
      session: null,
    });

    const okReset = parseSupabaseAuthEnvelope({ data: {}, error: null });
    assert.deepEqual(okReset, {
      ok: true,
      error: null,
      hasSession: false,
      session: null,
    });

    const errInstance = new Error('Invalid login credentials');
    const okErrorEnvelope = parseSupabaseAuthEnvelope({
      data: null,
      error: errInstance,
    });
    assert.equal(okErrorEnvelope.ok, true);
    if (okErrorEnvelope.ok) {
      assert.equal(okErrorEnvelope.error, errInstance);
      assert.equal(okErrorEnvelope.hasSession, false);
      assert.equal(okErrorEnvelope.session, null);
    }

    // Null-prototype plain objects without own __proto__ are accepted safely.
    const nullProtoEnv = Object.assign(Object.create(null), {
      data: Object.assign(Object.create(null), {
        session: Object.assign(Object.create(null), {
          access_token: 'valid-token',
        }),
      }),
      error: null,
    });
    const parsedNullProto = parseSupabaseAuthEnvelope(nullProtoEnv);
    assert.equal(parsedNullProto.ok, true);
    if (parsedNullProto.ok) {
      assert.equal(parsedNullProto.hasSession, true);
    }
  });
});

describe('Wave 157 concurrency lock, stale sequence invalidation, timeouts, and auth flows (DOS/Rate#5494)', () => {
  it('blocks overlapping handleSubmit and handleSendOtpCode calls synchronously via inFlightRef', async () => {
    const refs = createRefs();
    const spy = createCallbacksSpy();
    const deferred = createDeferred<unknown>();
    let signInCalls = 0;
    let otpCalls = 0;

    const supabase = createStubSupabase({
      signInWithPassword: () => {
        signInCalls += 1;
        return deferred.promise;
      },
      signInWithOtp: async () => {
        otpCalls += 1;
        return { data: {}, error: null };
      },
    });

    const firstPromise = executeAuthPortalSubmission({
      mode: 'login',
      email: 'user@rate.vn',
      password: 'password123',
      confirmPassword: '',
      fullName: '',
      otpToken: '',
      redirectTarget: '/watchlist',
      origin: 'https://rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => supabase,
      timeoutMs: 500,
    });

    assert.equal(refs.inFlightRef.current, true);

    const overlappingSubmit = await executeAuthPortalSubmission({
      mode: 'login',
      email: 'user@rate.vn',
      password: 'password123',
      confirmPassword: '',
      fullName: '',
      otpToken: '',
      redirectTarget: '/watchlist',
      origin: 'https://rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => supabase,
      timeoutMs: 500,
    });

    const overlappingOtp = await executeSendOtpRequest({
      email: 'user@rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => supabase,
      timeoutMs: 500,
    });

    assert.equal(overlappingSubmit, 'ignored_in_flight');
    assert.equal(overlappingOtp, 'ignored_in_flight');
    assert.equal(signInCalls, 1);
    assert.equal(otpCalls, 0);

    deferred.resolve({ data: { session: VALID_SESSION }, error: null });
    const firstOutcome = await firstPromise;
    assert.equal(firstOutcome, 'success');
    assert.equal(refs.inFlightRef.current, false);
    assert.deepEqual(spy.loadingHistory, [true, false]);
    assert.deepEqual(spy.successes, [null, TEST_COPY.okLogin]);
    assert.deepEqual(spy.navigations, [
      { target: '/watchlist', refreshAfter: true },
    ]);
  });

  it('drops stale responses on mode switch and prevents stale finally from unlocking a newer request', async () => {
    const refs = createRefs();
    const spy = createCallbacksSpy();
    const loginDeferred = createDeferred<unknown>();
    const resetDeferred = createDeferred<unknown>();

    const supabase = createStubSupabase({
      signInWithPassword: () => loginDeferred.promise,
      resetPasswordForEmail: () => resetDeferred.promise,
    });

    // 1. Start login request (seq = 1).
    const staleLoginPromise = executeAuthPortalSubmission({
      mode: 'login',
      email: 'user@rate.vn',
      password: 'password123',
      confirmPassword: '',
      fullName: '',
      otpToken: '',
      redirectTarget: '/account',
      origin: 'https://rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => supabase,
      timeoutMs: 500,
    });

    // 2. Mode switches from login -> forgot-password (bumps seq = 2, clears inFlightRef).
    invalidateAuthPortalRequests(refs);
    assert.equal(refs.inFlightRef.current, false);

    // 3. Immediately start forgot-password request (seq = 3).
    const activeResetPromise = executeAuthPortalSubmission({
      mode: 'forgot-password',
      email: 'user@rate.vn',
      password: '',
      confirmPassword: '',
      fullName: '',
      otpToken: '',
      redirectTarget: '/account',
      origin: 'https://rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => supabase,
      timeoutMs: 500,
    });
    assert.equal(refs.inFlightRef.current, true);

    // 4. Stale login resolves while forgot-password is still in flight.
    loginDeferred.resolve({ data: { session: VALID_SESSION }, error: null });
    assert.equal(await staleLoginPromise, 'stale');

    // Must NOT navigate, must NOT set okLogin, and must NOT unlock inFlightRef or setLoading(false)!
    assert.equal(refs.inFlightRef.current, true);
    assert.deepEqual(spy.navigations, []);
    assert.equal(spy.successes.includes(TEST_COPY.okLogin), false);
    assert.deepEqual(spy.loadingHistory, [true, true]);

    // 5. Active forgot-password resolves cleanly and releases the lock.
    resetDeferred.resolve({ data: {}, error: null });
    assert.equal(await activeResetPromise, 'success');
    assert.equal(refs.inFlightRef.current, false);
    assert.deepEqual(spy.loadingHistory, [true, true, false]);
    assert.equal(spy.successes.at(-1), TEST_COPY.okResetSent);
  });

  it('drops stale responses and rejections after unmount without mutating state or navigating', async () => {
    const refs = createRefs();
    const spy = createCallbacksSpy();
    const otpDeferred = createDeferred<unknown>();

    const supabase = createStubSupabase({
      signInWithOtp: () => otpDeferred.promise,
    });

    const pending = executeSendOtpRequest({
      email: 'user@rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => supabase,
      timeoutMs: 500,
    });

    invalidateAuthPortalRequests(refs, { unmount: true });
    otpDeferred.reject(new Error('late network error'));

    assert.equal(await pending, 'stale');
    assert.deepEqual(spy.errors, [null]);
    assert.deepEqual(spy.successes, [null]);
    assert.deepEqual(spy.loadingHistory, [true]);

    // Post-unmount calls are ignored immediately.
    const afterUnmount = await executeSendOtpRequest({
      email: 'user@rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => supabase,
    });
    assert.equal(afterUnmount, 'ignored_in_flight');
  });

  it('recovers lock and shows localized errGeneric on timeout across all 6 Supabase Auth call paths', async () => {
    const never = () => new Promise<unknown>(() => {});

    const modesToTest: Array<{
      label: string;
      run: (
        refs: AuthPortalRequestRefs,
        spy: ReturnType<typeof createCallbacksSpy>
      ) => Promise<string>;
    }> = [
      {
        label: 'login signInWithPassword',
        run: (refs, spy) =>
          executeAuthPortalSubmission({
            mode: 'login',
            email: 'user@rate.vn',
            password: 'password123',
            confirmPassword: '',
            fullName: '',
            otpToken: '',
            redirectTarget: '/account',
            origin: 'https://rate.vn',
            copy: TEST_COPY,
            refs,
            callbacks: spy.callbacks,
            getSupabase: () =>
              createStubSupabase({ signInWithPassword: never }),
            timeoutMs: 15,
          }),
      },
      {
        label: 'register signUp',
        run: (refs, spy) =>
          executeAuthPortalSubmission({
            mode: 'register',
            email: 'user@rate.vn',
            password: 'password123',
            confirmPassword: 'password123',
            fullName: 'Alice',
            otpToken: '',
            redirectTarget: '/account',
            origin: 'https://rate.vn',
            copy: TEST_COPY,
            refs,
            callbacks: spy.callbacks,
            getSupabase: () => createStubSupabase({ signUp: never }),
            timeoutMs: 15,
          }),
      },
      {
        label: 'forgot-password resetPasswordForEmail',
        run: (refs, spy) =>
          executeAuthPortalSubmission({
            mode: 'forgot-password',
            email: 'user@rate.vn',
            password: '',
            confirmPassword: '',
            fullName: '',
            otpToken: '',
            redirectTarget: '/account',
            origin: 'https://rate.vn',
            copy: TEST_COPY,
            refs,
            callbacks: spy.callbacks,
            getSupabase: () =>
              createStubSupabase({ resetPasswordForEmail: never }),
            timeoutMs: 15,
          }),
      },
      {
        label: 'two-factor-auth signInWithOtp (submit)',
        run: (refs, spy) =>
          executeAuthPortalSubmission({
            mode: 'two-factor-auth',
            email: 'user@rate.vn',
            password: '',
            confirmPassword: '',
            fullName: '',
            otpToken: '',
            redirectTarget: '/account',
            origin: 'https://rate.vn',
            copy: TEST_COPY,
            refs,
            callbacks: spy.callbacks,
            getSupabase: () => createStubSupabase({ signInWithOtp: never }),
            timeoutMs: 15,
          }),
      },
      {
        label: 'two-factor-auth verifyOtp',
        run: (refs, spy) =>
          executeAuthPortalSubmission({
            mode: 'two-factor-auth',
            email: 'user@rate.vn',
            password: '',
            confirmPassword: '',
            fullName: '',
            otpToken: '123456',
            redirectTarget: '/account',
            origin: 'https://rate.vn',
            copy: TEST_COPY,
            refs,
            callbacks: spy.callbacks,
            getSupabase: () => createStubSupabase({ verifyOtp: never }),
            timeoutMs: 15,
          }),
      },
      {
        label: 'handleSendOtpCode signInWithOtp',
        run: (refs, spy) =>
          executeSendOtpRequest({
            email: 'user@rate.vn',
            copy: TEST_COPY,
            refs,
            callbacks: spy.callbacks,
            getSupabase: () => createStubSupabase({ signInWithOtp: never }),
            timeoutMs: 15,
          }),
      },
    ];

    for (const tc of modesToTest) {
      const refs = createRefs();
      const spy = createCallbacksSpy();
      const outcome = await tc.run(refs, spy);
      assert.equal(outcome, 'error', `${tc.label}: expected timeout error`);
      assert.equal(
        refs.inFlightRef.current,
        false,
        `${tc.label}: lock must be released after timeout`
      );
      assert.deepEqual(
        spy.loadingHistory,
        [true, false],
        `${tc.label}: loading must reset after timeout`
      );
      assert.equal(
        spy.errors.at(-1),
        TEST_COPY.errGeneric,
        `${tc.label}: timeout must show localized generic error`
      );
      assert.deepEqual(spy.navigations, []);
    }
  });

  it('requires a valid non-null session object on verifyOtp before showing success or navigating', async () => {
    const missingOrHostileVerifyResponses: unknown[] = [
      { data: { user: { id: 'u1' }, session: null }, error: null },
      { data: {}, error: null },
      { data: { session: {} }, error: null },
      { data: { session: { access_token: '' } }, error: null },
      { data: { session: 'not-an-object' }, error: null },
      null,
      JSON.parse(
        '{"__proto__":{"polluted":1},"data":{"session":{"access_token":"tok"}},"error":null}'
      ),
    ];

    for (const badResponse of missingOrHostileVerifyResponses) {
      const refs = createRefs();
      const spy = createCallbacksSpy();
      const outcome = await executeAuthPortalSubmission({
        mode: 'two-factor-auth',
        email: 'user@rate.vn',
        password: '',
        confirmPassword: '',
        fullName: '',
        otpToken: '123456',
        redirectTarget: '/watchlist',
        origin: 'https://rate.vn',
        copy: TEST_COPY,
        refs,
        callbacks: spy.callbacks,
        getSupabase: () =>
          createStubSupabase({
            verifyOtp: async () => badResponse,
          }),
        timeoutMs: 500,
      });

      assert.equal(outcome, 'error');
      assert.equal(spy.errors.at(-1), TEST_COPY.errGeneric);
      assert.deepEqual(spy.successes, [null]);
      assert.deepEqual(spy.navigations, []);
      assert.equal(refs.inFlightRef.current, false);
    }

    // Valid session succeeds and navigates.
    const refs = createRefs();
    const spy = createCallbacksSpy();
    const okOutcome = await executeAuthPortalSubmission({
      mode: 'two-factor-auth',
      email: 'user@rate.vn',
      password: '',
      confirmPassword: '',
      fullName: '',
      otpToken: '123456',
      redirectTarget: '/watchlist',
      origin: 'https://rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => createStubSupabase(),
      timeoutMs: 500,
    });
    assert.equal(okOutcome, 'success');
    assert.equal(spy.successes.at(-1), TEST_COPY.okOtpVerified);
    assert.deepEqual(spy.navigations, [
      { target: '/watchlist', refreshAfter: true },
    ]);
  });

  it('routes forgot-password redirectTo through buildAuthForgotPasswordRedirectUrl while preserving loginHref safely', async () => {
    const returnTarget =
      '/smartphones/iphone-16?variant=256gb#jreviews-section';
    const encoded = encodeURIComponent(returnTarget);

    assert.equal(
      buildAuthForgotPasswordRedirectUrl('https://rate.vn', returnTarget),
      `https://rate.vn/login?callbackUrl=${encoded}`
    );
    assert.equal(
      buildAuthForgotPasswordRedirectUrl('http://localhost:3000', returnTarget),
      `http://localhost:3000/login?callbackUrl=${encoded}`
    );
    assert.equal(
      buildAuthForgotPasswordRedirectUrl('https://rate.vn', '/'),
      'https://rate.vn/login'
    );
    assert.equal(
      buildAuthForgotPasswordRedirectUrl(
        'https://rate.vn',
        '//evil.example/phish'
      ),
      'https://rate.vn/login'
    );
    assert.equal(
      buildAuthForgotPasswordRedirectUrl('https://rate.vn', '/login'),
      'https://rate.vn/login'
    );
    assert.equal(
      buildAuthForgotPasswordRedirectUrl('javascript:alert(1)', returnTarget),
      `https://rate.vn/login?callbackUrl=${encoded}`
    );
    assert.equal(
      buildAuthForgotPasswordRedirectUrl(
        'https://user:pass@rate.vn',
        returnTarget
      ),
      `https://rate.vn/login?callbackUrl=${encoded}`
    );
    assert.equal(
      buildAuthForgotPasswordRedirectUrl('https://rate.vn\r\n', returnTarget),
      `https://rate.vn/login?callbackUrl=${encoded}`
    );
    assert.equal(
      buildAuthForgotPasswordRedirectUrl(
        'https://evil.com\uD800',
        returnTarget
      ),
      `https://rate.vn/login?callbackUrl=${encoded}`
    );
    // Consistent origin sanitization with buildAuthEmailRedirectUrl:
    assert.equal(
      buildAuthEmailRedirectUrl('https://rate.vn\r\n', returnTarget),
      `https://rate.vn${returnTarget}`
    );

    const seenRedirectTos: Array<string | undefined> = [];
    const refs = createRefs();
    const spy = createCallbacksSpy();

    const outcome = await executeAuthPortalSubmission({
      mode: 'forgot-password',
      email: 'user@rate.vn',
      password: '',
      confirmPassword: '',
      fullName: '',
      otpToken: '',
      redirectTarget: returnTarget,
      origin: 'https://user:secret@evil.example',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () =>
        createStubSupabase({
          resetPasswordForEmail: async (_email, options) => {
            seenRedirectTos.push(options?.redirectTo);
            return { data: {}, error: null };
          },
        }),
      timeoutMs: 500,
    });

    assert.equal(outcome, 'success');
    assert.deepEqual(seenRedirectTos, [
      `https://rate.vn/login?callbackUrl=${encoded}`,
    ]);
    assert.equal(spy.successes.at(-1), TEST_COPY.okResetSent);
  });

  it('preserves register auto-confirm vs email-confirm navigation and releases lock after validation errors', async () => {
    const refs = createRefs();
    const spy = createCallbacksSpy();

    // Validation failure must release lock cleanly.
    const shortOutcome = await executeAuthPortalSubmission({
      mode: 'register',
      email: 'user@rate.vn',
      password: '123',
      confirmPassword: '123',
      fullName: 'Alice',
      otpToken: '',
      redirectTarget: '/watchlist',
      origin: 'https://rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => {
        throw new Error('should not call getSupabase on validation error');
      },
    });
    assert.equal(shortOutcome, 'validation_error');
    assert.equal(refs.inFlightRef.current, false);
    assert.equal(spy.errors.at(-1), TEST_COPY.errPasswordShort);

    // Email confirmation required (session: null) -> shows okRegister, no navigation.
    const noSessionOutcome = await executeAuthPortalSubmission({
      mode: 'register',
      email: 'user@rate.vn',
      password: 'password123',
      confirmPassword: 'password123',
      fullName: 'Alice',
      otpToken: '',
      redirectTarget: '/watchlist',
      origin: 'https://rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => createStubSupabase(),
    });
    assert.equal(noSessionOutcome, 'success');
    assert.equal(spy.successes.at(-1), TEST_COPY.okRegister);
    assert.deepEqual(spy.navigations, []);

    // Auto-confirmed registration (valid session) -> shows okRegister and navigates.
    const withSessionOutcome = await executeAuthPortalSubmission({
      mode: 'register',
      email: 'user@rate.vn',
      password: 'password123',
      confirmPassword: 'password123',
      fullName: 'Alice',
      otpToken: '',
      redirectTarget: '/watchlist',
      origin: 'https://rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () =>
        createStubSupabase({
          signUp: async () => ({
            data: { session: VALID_SESSION },
            error: null,
          }),
        }),
    });
    assert.equal(withSessionOutcome, 'success');
    assert.deepEqual(spy.navigations, [
      { target: '/watchlist', refreshAfter: true },
    ]);
  });

  it('prevents timed-out real Supabase SDK login from overwriting a newer session and aborts in-flight fetch', async () => {
    const refs = createRefs();
    const spy = createCallbacksSpy();
    const cookies = new Map<string, string>();
    const slowFetchDeferred = createDeferred<void>();
    const seenSignals: Array<AbortSignal | null | undefined> = [];

    const client = createBrowserClient('https://mock.invalid', 'test-anon', {
      isSingleton: false,
      cookies: {
        getAll() {
          return [...cookies.entries()].map(([name, value]) => ({
            name,
            value,
          }));
        },
        setAll(items) {
          for (const { name, value } of items) {
            cookies.set(name, value);
          }
        },
      },
      global: {
        fetch: async (_input, init) => {
          seenSignals.push(init?.signal);
          const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
            email?: string;
          };
          const email = parsedBody.email ?? 'unknown@example.org';
          if (email.startsWith('old')) {
            // Intentionally ignore init.signal to prove late responses still cannot commit sessions.
            await slowFetchDeferred.promise;
          }
          return Response.json({
            user: { id: email, email },
            access_token: `token-${email}`,
            refresh_token: `refresh-${email}`,
            expires_in: 3600,
            token_type: 'bearer',
          });
        },
      },
    });

    const firstOutcome = await executeAuthPortalSubmission({
      mode: 'login',
      email: 'old@example.org',
      password: 'password123',
      confirmPassword: '',
      fullName: '',
      otpToken: '',
      redirectTarget: '/account',
      origin: 'https://rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => client,
      timeoutMs: 20,
    });
    assert.equal(firstOutcome, 'error');
    assert.equal(seenSignals[0]?.aborted, true);

    const secondOutcome = await executeAuthPortalSubmission({
      mode: 'login',
      email: 'new@example.org',
      password: 'password123',
      confirmPassword: '',
      fullName: '',
      otpToken: '',
      redirectTarget: '/account',
      origin: 'https://rate.vn',
      copy: TEST_COPY,
      refs,
      callbacks: spy.callbacks,
      getSupabase: () => client,
      timeoutMs: 500,
    });
    assert.equal(secondOutcome, 'success');
    assert.equal(
      (await client.auth.getSession()).data.session?.user.id,
      'new@example.org'
    );

    // Resolve the timed-out request late: must NOT overwrite the newer session!
    slowFetchDeferred.resolve();
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(
      (await client.auth.getSession()).data.session?.user.id,
      'new@example.org'
    );
  });

  it('handles revoked Proxy rejections and empty-string errors fail-closed without throwing', async () => {
    const throwingProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('getPrototypeOf trap');
        },
      }
    );

    assert.equal(isAuthRequestTimeoutError(createRevokedProxy({})), false);
    assert.equal(isAuthRequestTimeoutError(throwingProtoProxy), false);

    for (const hostileRejection of [
      createRevokedProxy({ message: 'revoked' }),
      throwingProtoProxy,
    ]) {
      const refs1 = createRefs();
      const spy1 = createCallbacksSpy();
      const submitOutcome = await executeAuthPortalSubmission({
        mode: 'login',
        email: 'user@rate.vn',
        password: 'password123',
        confirmPassword: '',
        fullName: '',
        otpToken: '',
        redirectTarget: '/account',
        origin: 'https://rate.vn',
        copy: TEST_COPY,
        refs: refs1,
        callbacks: spy1.callbacks,
        getSupabase: () =>
          createStubSupabase({
            signInWithPassword: () => Promise.reject(hostileRejection),
          }),
      });
      assert.equal(submitOutcome, 'error');
      assert.equal(spy1.errors.at(-1), TEST_COPY.errGeneric);
      assert.equal(refs1.inFlightRef.current, false);

      const refs2 = createRefs();
      const spy2 = createCallbacksSpy();
      const otpOutcome = await executeSendOtpRequest({
        email: 'user@rate.vn',
        copy: TEST_COPY,
        refs: refs2,
        callbacks: spy2.callbacks,
        getSupabase: () =>
          createStubSupabase({
            signInWithOtp: () => Promise.reject(hostileRejection),
          }),
      });
      assert.equal(otpOutcome, 'error');
      assert.equal(spy2.errors.at(-1), TEST_COPY.errGeneric);
      assert.equal(refs2.inFlightRef.current, false);
    }

    // Empty-string error envelope `{ data: null, error: '' }` must fail closed, never succeed.
    const refs3 = createRefs();
    const spy3 = createCallbacksSpy();
    const emptyErrOutcome = await executeSendOtpRequest({
      email: 'user@rate.vn',
      copy: TEST_COPY,
      refs: refs3,
      callbacks: spy3.callbacks,
      getSupabase: () =>
        createStubSupabase({
          signInWithOtp: async () => ({ data: null, error: '' }),
        }),
    });
    assert.equal(emptyErrOutcome, 'error');
    assert.equal(spy3.errors.at(-1), TEST_COPY.errGeneric);
    assert.deepEqual(spy3.successes, [null]);
  });

  it('guards RateAuthPortal.tsx source against raw redirectTo concatenation, em-dashes, and /10 strings', () => {
    assert.equal(
      portalSrc.includes('`${origin}${loginHref}`'),
      false,
      'RateAuthPortal.tsx must not concatenate raw origin + loginHref for forgot-password redirectTo'
    );
    assert.ok(portalSrc.includes('inFlightRef'));
    assert.ok(portalSrc.includes('requestSeqRef'));
    assert.ok(portalSrc.includes('withAuthRequestTimeout'));
    assert.ok(portalSrc.includes('parseSupabaseAuthEnvelope'));
    assert.ok(portalSrc.includes('buildAuthForgotPasswordRedirectUrl'));
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(portalSrc), false);
    assert.equal(/\/10\b/.test(portalSrc), false);
  });
});
