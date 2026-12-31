import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import enMessages from '../../../../../../locales/en.json';
import viMessages from '../../../../../../locales/vi.json';
import NavbarUserMenu, {
  NavbarMobileAuth,
  NavbarMobileLocale,
  applyNavbarLocaleSwitch,
  extractNavbarAuthUser,
  getNavbarAuthUserSnapshot,
  hasSupabaseAuthCookie,
  performNavbarSignOut,
  resetNavbarAuthStoreForTests,
  runGuardedSignOut,
  setNavbarSupabaseLoaderForTests,
  subscribeNavbarAuthUser,
  type NavbarSupabaseAuthClient,
} from '../NavbarUserMenu';

const testDir = dirname(fileURLToPath(import.meta.url));
const navbarDir = join(testDir, '..');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-navbar-user-menu',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function renderWithLocale(locale: 'vi' | 'en', element: React.ReactElement) {
  const messages = (locale === 'en' ? enMessages : viMessages) as Record<
    string,
    unknown
  >;
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        PathnameContext.Provider,
        { value: '/smartphones' },
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          element
        )
      )
    )
  );
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function main() {
  // 1. Renamed priceWatchCta in vi.json and kept EN intact.
  assert.equal(viMessages.rate.nav.priceWatchCta, 'Canh giá');
  assert.equal(enMessages.rate.nav.priceWatchCta, 'Price watch');

  // 2. Closed SSR markup emits only the compact trigger (0 dropdown bytes, ARIA intact).
  for (const locale of ['vi', 'en'] as const) {
    const html = renderWithLocale(locale, React.createElement(NavbarUserMenu));
    assert.match(html, /data-testid="navbar-user-menu-trigger"/);
    assert.match(html, /aria-haspopup="menu"/);
    assert.match(html, /aria-expanded="false"/);
    assert.doesNotMatch(
      html,
      /data-testid="navbar-user-menu"/,
      `${locale}: closed dropdown must emit zero menu DOM bytes on SSR`
    );
    assert.doesNotMatch(html, /[\u2013\u2014]/);

    const mobileAuthHtml = renderWithLocale(
      locale,
      React.createElement(NavbarMobileAuth)
    );
    assert.match(mobileAuthHtml, /href="\/login"/);
    assert.match(mobileAuthHtml, /href="\/register"/);
    assert.match(mobileAuthHtml, /data-testid="mobile-auth-sign-in"/);
    assert.match(mobileAuthHtml, /data-testid="mobile-auth-register"/);

    const mobileLocaleHtml = renderWithLocale(
      locale,
      React.createElement(NavbarMobileLocale)
    );
    assert.match(mobileLocaleHtml, /data-testid="mobile-locale-switcher"/);
    assert.match(mobileLocaleHtml, /data-testid="mobile-locale-vi"/);
    assert.match(mobileLocaleHtml, /data-testid="mobile-locale-en"/);
    assert.match(mobileLocaleHtml, /aria-pressed="true"/);
  }

  // 3. Auth cookie detection (standard, chunked, and non-auth cookies).
  assert.equal(hasSupabaseAuthCookie(''), false);
  assert.equal(hasSupabaseAuthCookie('NEXT_LOCALE=vi; foo=bar'), false);
  assert.equal(
    hasSupabaseAuthCookie('sb-abc123-auth-token=base64-session'),
    true
  );
  assert.equal(
    hasSupabaseAuthCookie('NEXT_LOCALE=vi; sb-proj-auth-token.0=chunk0'),
    true
  );

  // 4. Auth user extraction sanitizes control chars / lone surrogates safely.
  assert.equal(extractNavbarAuthUser(null), null);
  assert.equal(extractNavbarAuthUser(undefined), null);
  assert.equal(extractNavbarAuthUser('not-an-object'), null);
  assert.deepEqual(
    extractNavbarAuthUser({
      email: 'buyer@rate.vn',
      user_metadata: { full_name: '  An\u0000 Nguyen\uD800  ' },
    }),
    { label: 'An Nguyen', email: 'buyer@rate.vn', initial: 'A' }
  );
  assert.deepEqual(extractNavbarAuthUser({ email: 'minh@example.com' }), {
    label: 'minh@example.com',
    email: 'minh@example.com',
    initial: 'M',
  });
  assert.deepEqual(extractNavbarAuthUser({}), {
    label: 'User',
    email: null,
    initial: 'U',
  });

  // 5. Behavioral tests for auth store lifecycle, lazy loader, and signOut({ scope: 'local' }).
  const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const origKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  try {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
    let mockCookie = '';
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: {
        get cookie() {
          return mockCookie;
        },
      },
      configurable: true,
      writable: true,
    });

    let loaderCalls = 0;
    let unsubscribeCalls = 0;
    const signOutScopes: Array<string | undefined> = [];
    let nextSignOutError: unknown = null;
    let nextSignOutClearsSession = false;
    let currentSession: { readonly user?: unknown } | null = {
      user: {
        email: 'buyer@rate.vn',
        user_metadata: { full_name: 'Buyer One' },
      },
    };
    let authChangeCb:
      | ((event: string, session: { readonly user?: unknown } | null) => void)
      | null = null;

    const mockClient: NavbarSupabaseAuthClient = {
      auth: {
        async getSession() {
          return {
            data: {
              session: currentSession,
            },
          };
        },
        onAuthStateChange(cb) {
          authChangeCb = cb;
          return {
            data: {
              subscription: {
                unsubscribe() {
                  unsubscribeCalls += 1;
                },
              },
            },
          };
        },
        async signOut(options) {
          signOutScopes.push(options?.scope);
          if (nextSignOutClearsSession) {
            currentSession = null;
            authChangeCb?.('SIGNED_OUT', null);
          }
          return { error: nextSignOutError };
        },
      },
    };

    // 5a. Anonymous visitor (no auth cookie) does NOT call Supabase loader (#756).
    resetNavbarAuthStoreForTests();
    setNavbarSupabaseLoaderForTests(async () => {
      loaderCalls += 1;
      return mockClient;
    });
    const anonUnsub = subscribeNavbarAuthUser(() => {});
    await flushMicrotasks();
    assert.equal(loaderCalls, 0);
    assert.equal(getNavbarAuthUserSnapshot(), null);
    anonUnsub();

    // 5b. Signed-in cookie hydrates session once across 2 subscribers, handles
    // sign-in / sign-out events, and unsubscribes only when the last unmounts.
    mockCookie = 'sb-demo-auth-token=session-xyz';
    let notifications = 0;
    const unsub1 = subscribeNavbarAuthUser(() => {
      notifications += 1;
    });
    const unsub2 = subscribeNavbarAuthUser(() => {
      notifications += 1;
    });
    await flushMicrotasks();
    assert.equal(loaderCalls, 1);
    assert.deepEqual(getNavbarAuthUserSnapshot(), {
      label: 'Buyer One',
      email: 'buyer@rate.vn',
      initial: 'B',
    });
    assert.ok(notifications >= 2);

    // onAuthStateChange updates user & clears on sign-out.
    assert.ok(authChangeCb);
    const emitAuth = authChangeCb as (
      event: string,
      session: { readonly user?: unknown } | null
    ) => void;
    emitAuth('USER_UPDATED', {
      user: { email: 'vip@rate.vn', user_metadata: { name: 'VIP Buyer' } },
    });
    assert.deepEqual(getNavbarAuthUserSnapshot(), {
      label: 'VIP Buyer',
      email: 'vip@rate.vn',
      initial: 'V',
    });

    // 5c. signOut resolving with { error } while session remains active preserves signed-in state.
    nextSignOutError = new Error('network down');
    nextSignOutClearsSession = false;
    const failedSignOut = await performNavbarSignOut();
    assert.deepEqual(failedSignOut, { ok: false });
    assert.deepEqual(signOutScopes, ['local']);
    assert.deepEqual(getNavbarAuthUserSnapshot(), {
      label: 'VIP Buyer',
      email: 'vip@rate.vn',
      initial: 'V',
    });

    // 5d. signOut resolving with { error } AFTER local session is already cleared (auth-js
    // emits SIGNED_OUT before network call) treats missing session as signed out.
    nextSignOutError = new Error('network offline');
    nextSignOutClearsSession = true;
    const localClearedSignOut = await performNavbarSignOut();
    assert.deepEqual(localClearedSignOut, { ok: true });
    assert.deepEqual(signOutScopes, ['local', 'local']);
    assert.equal(getNavbarAuthUserSnapshot(), null);

    // 5e. signOut succeeding clears snapshot & returns ok: true.
    emitAuth('SIGNED_IN', {
      user: { email: 'vip2@rate.vn', user_metadata: { name: 'VIP Two' } },
    });
    nextSignOutError = null;
    nextSignOutClearsSession = true;
    const okSignOut = await performNavbarSignOut();
    assert.deepEqual(okSignOut, { ok: true });
    assert.deepEqual(signOutScopes, ['local', 'local', 'local']);
    assert.equal(getNavbarAuthUserSnapshot(), null);

    // 5f. Unsubscribing one of two subscribers keeps listener alive; last tears down
    // while keeping cached snapshot to avoid guest-flash on client route remounts.
    emitAuth('SIGNED_IN', {
      user: { email: 'persist@rate.vn', user_metadata: { name: 'Persist' } },
    });
    unsub1();
    assert.equal(unsubscribeCalls, 0);
    unsub2();
    assert.equal(unsubscribeCalls, 1);
    assert.deepEqual(getNavbarAuthUserSnapshot(), {
      label: 'Persist',
      email: 'persist@rate.vn',
      initial: 'P',
    });

    // Clearing auth cookie resets stale snapshot when a new subscriber mounts.
    mockCookie = '';
    const clearedUnsub = subscribeNavbarAuthUser(() => {});
    assert.equal(getNavbarAuthUserSnapshot(), null);
    clearedUnsub();

    // 5g. runGuardedSignOut suppresses re-entrant clicks while pending,
    // preserves error state on failure, and resets so retry succeeds (#6997).
    const cookieWrites: string[] = [];
    Object.defineProperty(globalThis, 'document', {
      value: {
        get cookie() {
          return cookieWrites.at(-1) ?? '';
        },
        set cookie(val: string) {
          cookieWrites.push(val);
        },
      },
      configurable: true,
      writable: true,
    });
    let resolvePendingSignOut:
      ((res: { readonly error: unknown }) => void) | null = null;
    let guardedSignOutCalls = 0;
    setNavbarSupabaseLoaderForTests(async () => ({
      auth: {
        async getSession() {
          return { data: { session: currentSession } };
        },
        onAuthStateChange() {
          return { data: { subscription: { unsubscribe() {} } } };
        },
        signOut() {
          guardedSignOutCalls += 1;
          return new Promise((resolve) => {
            resolvePendingSignOut = resolve;
          });
        },
      },
    }));
    const inFlightRef = { current: false };
    const pendingEvents: boolean[] = [];
    const errorEvents: boolean[] = [];
    let successCount = 0;
    currentSession = { user: { email: 'retry@rate.vn' } };

    const firstAttempt = runGuardedSignOut(inFlightRef, {
      setSigningOut: (pending) => pendingEvents.push(pending),
      setSignOutError: (hasError) => errorEvents.push(hasError),
      onSuccess: () => {
        successCount += 1;
      },
    });
    // Synchronous re-entrant click while request is in flight must be ignored.
    const duplicateAttempt = await runGuardedSignOut(inFlightRef, {
      setSigningOut: (pending) => pendingEvents.push(pending),
      setSignOutError: (hasError) => errorEvents.push(hasError),
      onSuccess: () => {
        successCount += 1;
      },
    });
    assert.equal(duplicateAttempt, false);
    assert.equal(inFlightRef.current, true);
    await flushMicrotasks();
    assert.equal(guardedSignOutCalls, 1);
    assert.ok(resolvePendingSignOut);
    (resolvePendingSignOut as (res: { readonly error: unknown }) => void)({
      error: new Error('temp failure'),
    });
    assert.equal(await firstAttempt, false);
    assert.equal(inFlightRef.current, false);
    assert.deepEqual(pendingEvents, [true, false]);
    assert.deepEqual(errorEvents, [false, true]);
    assert.equal(successCount, 0);

    // Retry after failure clears error and completes cleanly.
    setNavbarSupabaseLoaderForTests(async () => ({
      auth: {
        async getSession() {
          return { data: { session: null } };
        },
        onAuthStateChange() {
          return { data: { subscription: { unsubscribe() {} } } };
        },
        async signOut() {
          guardedSignOutCalls += 1;
          currentSession = null;
          return { error: null };
        },
      },
    }));
    const retryAttempt = await runGuardedSignOut(inFlightRef, {
      setSigningOut: (pending) => pendingEvents.push(pending),
      setSignOutError: (hasError) => errorEvents.push(hasError),
      onSuccess: () => {
        successCount += 1;
      },
    });
    assert.equal(retryAttempt, true);
    assert.equal(guardedSignOutCalls, 2);
    assert.equal(inFlightRef.current, false);
    assert.deepEqual(pendingEvents, [true, false, true, false]);
    assert.deepEqual(errorEvents, [false, true, false]);
    assert.equal(successCount, 1);

    // 5h. Desktop User Menu locale switch writes NEXT_LOCALE, sanitizes
    // path/query (stripping any /vi|/en|/cs prefix), omits `{ locale }` so
    // next-intl does not force /vi/* or /en/* under localePrefix: 'never'
    // (#6997, #7064), and refreshes.
    const replaceCalls: Array<{
      href: string;
      options: { locale?: string } | undefined;
    }> = [];
    let refreshCalls = 0;
    const mockSwitchRouter = {
      replace: (href: string, options?: { locale?: string }) => {
        replaceCalls.push({ href, options });
      },
      refresh: () => {
        refreshCalls += 1;
      },
    };
    const noopResult = applyNavbarLocaleSwitch({
      nextLocale: 'vi',
      currentLocale: 'vi',
      pathname: '/faq',
      rawSearch: '',
      router: mockSwitchRouter,
    });
    assert.equal(noopResult, false);
    assert.equal(cookieWrites.length, 0);
    assert.equal(replaceCalls.length, 0);
    assert.equal(refreshCalls, 0);

    const switched = applyNavbarLocaleSwitch({
      nextLocale: 'en',
      currentLocale: 'vi',
      pathname: '/smartphones',
      rawSearch: '?brand=apple',
      router: mockSwitchRouter,
    });
    assert.equal(switched, true);
    assert.equal(
      cookieWrites.at(-1),
      'NEXT_LOCALE=en; path=/; max-age=31536000; SameSite=Lax'
    );
    assert.deepEqual(replaceCalls, [
      { href: '/smartphones?brand=apple', options: undefined },
    ]);
    assert.equal(refreshCalls, 1);

    // EN -> VI across /faq (including unstripped /en/faq) and sibling trust routes
    // emits canonical unprefixed paths without `{ locale }` (#7064).
    for (const [inputPath, expectedPath] of [
      ['/faq', '/faq'],
      ['/en/faq', '/faq'],
      ['/about-us', '/about-us'],
      ['/en/about-us', '/about-us'],
      ['/contact-us', '/contact-us'],
      ['/privacy-policy', '/privacy-policy'],
      ['/terms', '/terms'],
    ] as const) {
      const beforeCount: number = replaceCalls.length;
      const beforeRefresh: number = refreshCalls;
      const ok = applyNavbarLocaleSwitch({
        nextLocale: 'vi',
        currentLocale: 'en',
        pathname: inputPath,
        rawSearch: '',
        router: mockSwitchRouter,
      });
      assert.equal(ok, true);
      assert.equal(
        cookieWrites.at(-1),
        'NEXT_LOCALE=vi; path=/; max-age=31536000; SameSite=Lax'
      );
      assert.equal(replaceCalls.length, beforeCount + 1);
      assert.deepEqual(replaceCalls.at(-1), {
        href: expectedPath,
        options: undefined,
      });
      assert.equal(refreshCalls, beforeRefresh + 1);
    }

    const sanitizedSwitch = applyNavbarLocaleSwitch({
      nextLocale: 'vi',
      currentLocale: 'en',
      pathname: '//evil.example/phish',
      rawSearch: '',
      router: mockSwitchRouter,
    });
    assert.equal(sanitizedSwitch, true);
    assert.deepEqual(replaceCalls.at(-1), { href: '/', options: undefined });

    // Restricted cookie-write fallback passes `{ locale }` so proxy.ts can
    // emit Set-Cookie on the 308 redirect.
    const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', {
      value: {
        get cookie() {
          return '';
        },
        set cookie(_val: string) {
          throw new Error('SecurityError: cookie write blocked');
        },
      },
      configurable: true,
      writable: true,
    });
    try {
      const fallbackSwitch = applyNavbarLocaleSwitch({
        nextLocale: 'vi',
        currentLocale: 'en',
        pathname: '/en/faq',
        rawSearch: '',
        router: mockSwitchRouter,
      });
      assert.equal(fallbackSwitch, true);
      assert.deepEqual(replaceCalls.at(-1), {
        href: '/faq',
        options: { locale: 'vi' },
      });
    } finally {
      if (prevDocDesc) {
        Object.defineProperty(globalThis, 'document', prevDocDesc);
      }
    }
  } finally {
    resetNavbarAuthStoreForTests();
    if (origWindowDesc) {
      Object.defineProperty(globalThis, 'window', origWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (origDocDesc) {
      Object.defineProperty(globalThis, 'document', origDocDesc);
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
    if (origUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
    if (origKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origKey;
  }

  // 6. Source hygiene: 0 document listeners while closed, aria-disabled sign-out (#6997),
  // lazy Supabase import, zero em/en-dashes.
  const src = readFileSync(join(navbarDir, 'NavbarUserMenu.tsx'), 'utf8');
  assert.match(src, /if \(!open\) return;/);
  assert.match(src, /subscribeThemeChoice/);
  assert.match(src, /sanitizeSwitcherLocale/);
  assert.match(src, /NEXT_LOCALE=/);
  assert.doesNotMatch(src, /(?<!aria-)\bdisabled=\{signingOut\}/);
  assert.equal(
    (src.match(/aria-disabled=\{signingOut\}/g) ?? []).length,
    2,
    'both desktop and mobile sign-out buttons must use aria-disabled={signingOut}'
  );
  assert.match(src, /aria-disabled:cursor-not-allowed/);
  assert.match(src, /aria-disabled:opacity-60/);
  assert.doesNotMatch(src, /^import[^;]*'@\/lib\/supabase\/browser'/m);
  assert.match(src, /await import\('@\/lib\/supabase\/browser'\)/);
  assert.doesNotMatch(src, /[\u2013\u2014]/);
  assert.doesNotMatch(src, /react-icons/);

  console.log('✅ navbar-user-menu passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
