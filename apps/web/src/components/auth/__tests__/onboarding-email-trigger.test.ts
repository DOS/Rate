import assert from 'node:assert/strict';
import {
  ONBOARDING_WELCOME_ENDPOINT,
  getOnboardingTriggerStorageKey,
  hasSupabaseSessionCookie,
  resolveClientOnboardingLocale,
  triggerOnboardingEmailOnce,
  type OnboardingTriggerStorage,
} from '../OnboardingEmailTrigger';

const TEST_USER_ID = '11111111-2222-4333-8444-555555555555';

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

async function runTests() {
  // 1. Supabase session cookie detection
  assert.equal(hasSupabaseSessionCookie(''), false);
  assert.equal(hasSupabaseSessionCookie('NEXT_LOCALE=vi; theme=dark'), false);
  assert.equal(
    hasSupabaseSessionCookie(
      'NEXT_LOCALE=vi; sb-gulptwduchsjcsbndmua-auth-token=abc'
    ),
    true
  );
  assert.equal(
    hasSupabaseSessionCookie(
      'sb-demo-auth-token.0=chunk0; sb-demo-auth-token.1=chunk1'
    ),
    true
  );

  // 2. Client locale resolution
  assert.equal(
    resolveClientOnboardingLocale({
      cookieHeader: 'NEXT_LOCALE=en',
      htmlLang: 'vi',
      navigatorLanguage: 'cs-CZ',
    }),
    'en'
  );
  assert.equal(
    resolveClientOnboardingLocale({
      cookieHeader: '',
      htmlLang: 'cs-CZ',
      navigatorLanguage: 'en-US',
    }),
    'cs'
  );
  assert.equal(
    resolveClientOnboardingLocale({
      cookieHeader: '',
      htmlLang: '',
      navigatorLanguage: 'en-GB',
    }),
    'en'
  );
  assert.equal(
    resolveClientOnboardingLocale({
      cookieHeader: '',
      htmlLang: '',
      navigatorLanguage: 'fr-FR',
    }),
    'vi'
  );

  // 3. Unconfirmed email or invalid user is skipped without calling fetch
  {
    let fetchCalls = 0;
    const storage = createMemoryStorage();
    const memoryCache = new Set<string>();
    const res = await triggerOnboardingEmailOnce({
      user: {
        id: TEST_USER_ID,
        email: 'buyer@example.com',
        email_confirmed_at: null,
      },
      locale: 'vi',
      storage,
      memoryCache,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(res, 'skipped');
    assert.equal(fetchCalls, 0);
  }

  // 4. First confirmed call triggers POST once, deduplicates via sessionStorage + memory, zero PII in storage
  {
    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> =
      [];
    const storage = createMemoryStorage();
    const memoryCache = new Set<string>();
    const user = {
      id: TEST_USER_ID,
      email: 'buyer@example.com',
      email_confirmed_at: '2026-12-19T00:00:00.000Z',
    };

    const first = await triggerOnboardingEmailOnce({
      user,
      locale: 'en',
      storage,
      memoryCache,
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url: String(url), init });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    assert.equal(first, 'triggered');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0]!.url, ONBOARDING_WELCOME_ENDPOINT);
    assert.equal(fetchCalls[0]!.init?.method, 'POST');
    assert.equal(fetchCalls[0]!.init?.credentials, 'same-origin');
    assert.equal(fetchCalls[0]!.init?.keepalive, true);
    assert.deepEqual(JSON.parse(String(fetchCalls[0]!.init?.body)), {
      locale: 'en',
    });

    // Storage stores only '1' keyed by opaque UUID (zero email PII)
    const dump = storage.dump();
    assert.deepEqual(dump, {
      [getOnboardingTriggerStorageKey(TEST_USER_ID)]: '1',
    });
    assert.equal(JSON.stringify(dump).includes('buyer@example.com'), false);

    // Second call in same session (same memoryCache) skips
    const second = await triggerOnboardingEmailOnce({
      user,
      locale: 'en',
      storage,
      memoryCache,
      fetchImpl: async () => {
        fetchCalls.push({ url: 'unexpected', init: undefined });
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(second, 'skipped');
    assert.equal(fetchCalls.length, 1);

    // Third call after soft reload (fresh memoryCache, same sessionStorage) also skips
    const third = await triggerOnboardingEmailOnce({
      user,
      locale: 'en',
      storage,
      memoryCache: new Set<string>(),
      fetchImpl: async () => {
        fetchCalls.push({ url: 'unexpected', init: undefined });
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(third, 'skipped');
    assert.equal(fetchCalls.length, 1);
  }

  // 5. Swallows fetch rejection and storage SecurityError silently (non-blocking)
  {
    const throwingStorage: OnboardingTriggerStorage = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    const res = await triggerOnboardingEmailOnce({
      user: {
        id: TEST_USER_ID,
        email: 'buyer@example.com',
        email_confirmed_at: '2026-12-19T00:00:00.000Z',
      },
      locale: 'vi',
      storage: throwingStorage,
      memoryCache: new Set<string>(),
      fetchImpl: async () => {
        throw new TypeError('network down');
      },
    });
    assert.equal(res, 'triggered');
  }

  console.warn('✅ onboarding-email-trigger.test.ts passed');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
