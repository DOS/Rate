import assert from 'node:assert/strict';
import Module from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import ContentText, { sanitizeContentText } from '../ContentText';
import ExportMenu, { sanitizeExportLabel } from '../ExportMenu';
import InfoTip, { sanitizeInfoTipText } from '../InfoTip';
import {
  formatSwitcherAriaLabel,
  getSwitcherShortCode,
  sanitizeSwitcherLocale,
  sanitizeSwitcherPathname,
  sanitizeSwitcherQueryString,
} from '../LocaleSwitcher';
import SpecText, { sanitizeSpecText } from '../SpecText';
import ThemeToggle, {
  ThemeCycleButton,
  sanitizeThemeChoice,
} from '../ThemeToggle';

const catalogs = { vi: viMessages, en: enMessages } as const;

const Provider = NextIntlClientProvider as unknown as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /\p{Cc}/u;

const LONE_HI = '\uD800';
const LONE_LO = '\uDC00';
const VALID_EMOJI = '\uD83D\uDE00';

function renderIntl(
  locale: keyof typeof catalogs,
  element: React.ReactElement
): string {
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages: catalogs[locale], timeZone: 'Asia/Ho_Chi_Minh' },
      element
    )
  );
}

function assertCleanOutput(html: string, context: string): void {
  assert.equal(
    HAS_LONE_SURROGATE_RE.test(html),
    false,
    `${context}: must not emit lone UTF-16 surrogates`
  );
  assert.equal(
    CONTROL_CHAR_RE.test(html),
    false,
    `${context}: must not emit control characters`
  );
}

async function loadNavigationProgress() {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = { bar: 'bar' };
    };
  }
  return import('../NavigationProgress');
}

function testLocaleSwitcherGuards(): void {
  // Locale allowlist, lone surrogates, control chars, and prototype-pollution keys.
  assert.equal(sanitizeSwitcherLocale('en'), 'en');
  assert.equal(sanitizeSwitcherLocale(`  CS\u0000${LONE_HI}  `), 'cs');
  assert.equal(sanitizeSwitcherLocale('__proto__', 'en'), 'en');
  assert.equal(sanitizeSwitcherLocale('constructor', 'cs'), 'cs');
  assert.equal(sanitizeSwitcherLocale('prototype', 'vi'), 'vi');
  assert.equal(sanitizeSwitcherLocale('toString', 'en'), 'en');
  assert.equal(sanitizeSwitcherLocale('fr; path=/evil', 'vi'), 'vi');
  assert.equal(
    sanitizeSwitcherLocale('invalid', '__proto__' as unknown as 'vi'),
    'vi'
  );
  assert.equal(sanitizeSwitcherLocale(null, 'en'), 'en');

  // Prototype-safe short code lookup.
  assert.equal(getSwitcherShortCode('vi'), 'VI');
  assert.equal(getSwitcherShortCode('en'), 'EN');
  assert.equal(getSwitcherShortCode('cs'), 'CS');
  assert.equal(getSwitcherShortCode('__proto__'), 'VI');
  assert.equal(getSwitcherShortCode('constructor'), 'VI');
  assert.equal(getSwitcherShortCode('toString'), 'VI');

  // Pathname sanitization blocks open redirects, backslashes, and unsafe chars.
  assert.equal(sanitizeSwitcherPathname('/smartphones'), '/smartphones');
  assert.equal(
    sanitizeSwitcherPathname(`/smartphones\u0000${LONE_HI}?a=1#top`),
    '/smartphones'
  );
  assert.equal(sanitizeSwitcherPathname('//evil.example/phish'), '/');
  assert.equal(sanitizeSwitcherPathname('/\\evil.example'), '/');
  assert.equal(sanitizeSwitcherPathname('javascript:alert(1)'), '/');
  assert.equal(sanitizeSwitcherPathname(''), '/');
  assert.equal(sanitizeSwitcherPathname(undefined), '/');

  // Query string sanitization strips lone surrogates and control chars.
  assert.equal(
    sanitizeSwitcherQueryString(`??q=pixel${LONE_HI}\u0007&sort=price`),
    'q=pixel&sort=price'
  );
  assert.equal(sanitizeSwitcherQueryString(null), '');

  // Aria label sanitization strips lone surrogates and control chars, preserves emoji.
  assert.equal(
    formatSwitcherAriaLabel(
      `Select language${LONE_HI}\u0000 ${VALID_EMOJI}`,
      `EN${LONE_LO}\n`
    ),
    `Select language ${VALID_EMOJI}: EN`
  );
  assert.equal(
    formatSwitcherAriaLabel(undefined as unknown as string, 'VI'),
    'VI'
  );
}

function testThemeToggleGuards(): void {
  assert.equal(sanitizeThemeChoice('light'), 'light');
  assert.equal(sanitizeThemeChoice('dark'), 'dark');
  assert.equal(sanitizeThemeChoice('system'), 'system');
  assert.equal(sanitizeThemeChoice('__proto__'), 'system');
  assert.equal(sanitizeThemeChoice('constructor'), 'system');
  assert.equal(sanitizeThemeChoice('sepia'), 'system');
  assert.equal(sanitizeThemeChoice(null), 'system');
  assert.equal(sanitizeThemeChoice(42), 'system');

  const toggleHtml = renderIntl('en', React.createElement(ThemeToggle));
  assertCleanOutput(toggleHtml, 'ThemeToggle');
  assert.match(toggleHtml, /data-theme-choice="light"/);
  assert.match(toggleHtml, /data-theme-choice="dark"/);
  assert.match(toggleHtml, /data-theme-choice="system"/);

  const cycleHtml = renderIntl('en', React.createElement(ThemeCycleButton));
  assertCleanOutput(cycleHtml, 'ThemeCycleButton');
  assert.match(cycleHtml, /data-testid="theme-cycle"/);
}

function testInfoTipGuards(): void {
  assert.equal(
    sanitizeInfoTipText(
      `  Score info${LONE_HI}\u0000${LONE_LO} ${VALID_EMOJI} `
    ),
    `Score info ${VALID_EMOJI}`
  );
  assert.equal(sanitizeInfoTipText(null), '');

  const html = renderToStaticMarkup(
    React.createElement(InfoTip, {
      label: `About${LONE_HI}\u0007 rating`,
      text: `Weighted${LONE_LO}\u0000 summary ${VALID_EMOJI}`,
      testId: `tip\u0000${LONE_HI}-id`,
    })
  );
  assertCleanOutput(html, 'InfoTip');
  assert.match(html, /aria-label="About rating"/);
  assert.match(html, /data-testid="tip-id"/);
  assert.ok(html.includes(`Weighted summary ${VALID_EMOJI}`));
}

function testExportMenuGuards(): void {
  assert.equal(
    sanitizeExportLabel(` Export${LONE_HI}\u0000 data${LONE_LO} `),
    'Export data'
  );
  assert.equal(sanitizeExportLabel(undefined), '');

  const ExportMenuEl = ExportMenu as unknown as React.ComponentType<{
    label: string;
    className?: string;
  }>;
  const renderExport = (
    label: string,
    items: (close: () => void) => React.ReactNode
  ): string =>
    renderToStaticMarkup(
      React.createElement(
        ExportMenuEl,
        { label },
        items as unknown as React.ReactNode
      )
    );

  // Blank or control-only label suppresses rendering.
  const blankLabelHtml = renderExport(`\u0000${LONE_HI}   `, () =>
    React.createElement('button', { type: 'button' }, 'CSV')
  );
  assert.equal(blankLabelHtml, '');

  // Empty/invalid items suppress rendering.
  for (const emptyContent of [null, false, '', [], [null, false, '']]) {
    const emptyHtml = renderExport('Export', () => emptyContent);
    assert.equal(emptyHtml, '');
  }

  // Valid label and item render with sanitized label.
  const validHtml = renderExport(`Export${LONE_HI}\u0007 JSON`, () =>
    React.createElement('button', { type: 'button' }, 'JSON')
  );
  assertCleanOutput(validHtml, 'ExportMenu');
  assert.ok(validHtml.includes('Export JSON'));
  assert.ok(validHtml.includes('>JSON<'));
}

async function testNavigationProgressGuards(): Promise<void> {
  const {
    attachNavigationProgressListeners,
    clampNavigationTimeoutMs,
    leavesCurrentPage,
    startNavigationProgress,
  } = await loadNavigationProgress();

  const base = 'https://rate.vn/smartphones';

  // Safe same-origin URL parsing.
  assert.equal(leavesCurrentPage('/laptops', base), true);
  assert.equal(leavesCurrentPage('javascript:alert(1)', base), false);
  assert.equal(leavesCurrentPage('data:text/html,hi', base), false);
  assert.equal(leavesCurrentPage('/laptops\n?x=1', base), false);
  assert.equal(leavesCurrentPage(`/laptops${LONE_HI}`, base), false);
  assert.equal(leavesCurrentPage(`/${'a'.repeat(5000)}`, base), false);
  assert.equal(leavesCurrentPage('file:///etc/passwd', 'file:///tmp/a'), false);
  assert.equal(leavesCurrentPage('/laptops', 'about:blank'), false);

  // Timer bounds.
  assert.equal(clampNavigationTimeoutMs(Number.NaN), 8_000);
  assert.equal(clampNavigationTimeoutMs(Number.POSITIVE_INFINITY), 8_000);
  assert.equal(clampNavigationTimeoutMs(-50), 100);
  assert.equal(clampNavigationTimeoutMs(10), 100);
  assert.equal(clampNavigationTimeoutMs(5_000), 5_000);
  assert.equal(clampNavigationTimeoutMs(999_999), 30_000);

  // Throwing DOM/URL globals must not crash.
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  try {
    (globalThis as unknown as { window: unknown }).window = {
      get location() {
        throw new Error('blocked location');
      },
      dispatchEvent() {
        throw new Error('blocked dispatch');
      },
      addEventListener() {
        throw new Error('blocked addEventListener');
      },
      removeEventListener() {
        throw new Error('blocked removeEventListener');
      },
    };
    (globalThis as unknown as { document: unknown }).document = {
      get documentElement() {
        throw new Error('blocked documentElement');
      },
      addEventListener() {
        throw new Error('blocked doc addEventListener');
      },
      removeEventListener() {
        throw new Error('blocked doc removeEventListener');
      },
    };

    assert.equal(leavesCurrentPage('/laptops'), false);
    assert.doesNotThrow(() => startNavigationProgress('/laptops'));
    const cleanup = attachNavigationProgressListeners(() => {});
    assert.doesNotThrow(() => cleanup());
    const noopCleanup = attachNavigationProgressListeners(
      null as unknown as (active: boolean) => void
    );
    assert.doesNotThrow(() => noopCleanup());
  } finally {
    if (originalDocument === undefined) {
      delete (globalThis as { document?: Document }).document;
    } else {
      (globalThis as { document: Document }).document = originalDocument;
    }
    if (originalWindow === undefined) {
      delete (globalThis as { window?: Window }).window;
    } else {
      (globalThis as { window: Window }).window = originalWindow;
    }
  }
}

function testContentAndSpecTextGuards(): void {
  // ContentText sanitization and lang guards.
  assert.equal(
    sanitizeContentText(`Pin trâu${LONE_HI}\u0000 ${VALID_EMOJI}`),
    `Pin trâu ${VALID_EMOJI}`
  );
  assert.equal(sanitizeContentText(Number.NaN), '');
  assert.equal(sanitizeContentText(Number.POSITIVE_INFINITY), '');
  assert.equal(sanitizeContentText(42), 42);

  const viContentHtml = renderToStaticMarkup(
    React.createElement(ContentText, {
      text: `Màn hình đẹp${LONE_HI}\u0007 ${VALID_EMOJI}`,
      locale: 'en',
    })
  );
  assertCleanOutput(viContentHtml, 'ContentText(vi-in-en)');
  assert.equal(
    viContentHtml,
    `<span lang="vi">Màn hình đẹp ${VALID_EMOJI}</span>`
  );

  const badKnownLangHtml = renderToStaticMarkup(
    React.createElement(ContentText, {
      text: `Snapdragon${LONE_LO}\u0000 8 Elite`,
      locale: 'en',
      lang: '__proto__' as unknown as 'en',
    })
  );
  assertCleanOutput(badKnownLangHtml, 'ContentText(bad-knownLang)');
  assert.equal(badKnownLangHtml, 'Snapdragon 8 Elite');

  // SpecText sanitization across locales and non-finite numbers.
  assert.equal(
    sanitizeSpecText(`8 nhân${LONE_HI}\u0000 ${VALID_EMOJI}`),
    `8 nhân ${VALID_EMOJI}`
  );

  const specEnHtml = renderToStaticMarkup(
    React.createElement(SpecText, {
      text: `8 nhân${LONE_HI}\u0007, sạc nhanh${LONE_LO}`,
      locale: 'en',
    })
  );
  assertCleanOutput(specEnHtml, 'SpecText(en)');
  assert.equal(specEnHtml, '8-core, fast charging');

  const specNanHtml = renderToStaticMarkup(
    React.createElement(SpecText, {
      text: Number.NaN,
      locale: 'en',
    })
  );
  assert.equal(specNanHtml, '');
}

async function main(): Promise<void> {
  testLocaleSwitcherGuards();
  testThemeToggleGuards();
  testInfoTipGuards();
  testExportMenuGuards();
  await testNavigationProgressGuards();
  testContentAndSpecTextGuards();
  console.log('✅ elementary-interactive-guards passed');
}

void main();
