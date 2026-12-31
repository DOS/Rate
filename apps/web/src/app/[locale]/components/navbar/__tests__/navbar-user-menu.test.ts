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
  extractNavbarAuthUser,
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
}

// 3. Auth user extraction sanitizes control chars / lone surrogates safely.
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

// 4. Source hygiene: 0 document listeners while closed, ThemeToggle + LocaleSwitcher reused, zero em/en-dashes.
const src = readFileSync(join(navbarDir, 'NavbarUserMenu.tsx'), 'utf8');
assert.match(src, /if \(!open\) return;/);
assert.match(src, /subscribeThemeChoice/);
assert.match(src, /sanitizeSwitcherLocale/);
assert.match(src, /NEXT_LOCALE=/);
assert.match(src, /getBrowserSupabase/);
assert.doesNotMatch(src, /[\u2013\u2014]/);
assert.doesNotMatch(src, /react-icons/);

console.log('✅ navbar-user-menu passed');
