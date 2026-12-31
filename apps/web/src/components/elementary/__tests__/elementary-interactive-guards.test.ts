import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  attachLocaleSwitcherOutsideClick,
  formatSwitcherAriaLabel,
  getSwitcherShortCode,
  sanitizeSwitcherLocale,
  sanitizeSwitcherPathname,
  sanitizeSwitcherQueryString,
} from '../LocaleSwitcher';
import SpecText, { sanitizeSpecText } from '../SpecText';
import ThemeToggle, {
  ThemeCycleButton,
  getThemeChoiceServerSnapshot,
  getThemeChoiceSnapshot,
  sanitizeThemeChoice,
  subscribeThemeChoice,
} from '../ThemeToggle';
import {
  applyThemeChoice,
  THEME_ATTRIBUTE,
  THEME_CHANGE_EVENT,
  THEME_STORAGE_KEY,
} from '@/lib/theme';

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
  assert.equal(sanitizeSwitcherLocale(`  EN\u0000${LONE_HI}  `), 'en');
  assert.equal(sanitizeSwitcherLocale('cs'), 'vi');
  assert.equal(sanitizeSwitcherLocale('__proto__', 'en'), 'en');
  assert.equal(sanitizeSwitcherLocale('constructor', 'vi'), 'vi');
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
  assert.equal(getSwitcherShortCode('cs'), 'VI');
  assert.equal(getSwitcherShortCode('__proto__'), 'VI');
  assert.equal(getSwitcherShortCode('constructor'), 'VI');
  assert.equal(getSwitcherShortCode('toString'), 'VI');

  // Pathname sanitization blocks open redirects, backslashes, and unsafe chars.
  assert.equal(sanitizeSwitcherPathname('/smartphones'), '/smartphones');
  assert.equal(
    sanitizeSwitcherPathname(`/smartphones\u0000${LONE_HI}?a=1#top`),
    '/smartphones'
  );
  // Strip explicit /vi, /en, /cs locale prefixes so switchers emit canonical paths (#7064).
  assert.equal(sanitizeSwitcherPathname('/en/faq'), '/faq');
  assert.equal(sanitizeSwitcherPathname('/vi/faq'), '/faq');
  assert.equal(sanitizeSwitcherPathname('/cs/about-us'), '/about-us');
  assert.equal(sanitizeSwitcherPathname('/EN/terms'), '/terms');
  assert.equal(sanitizeSwitcherPathname('/en/vi/faq'), '/faq');
  assert.equal(sanitizeSwitcherPathname('/en'), '/');
  assert.equal(sanitizeSwitcherPathname('/en/'), '/');
  assert.equal(sanitizeSwitcherPathname('/en//evil.example'), '/evil.example');
  assert.equal(sanitizeSwitcherPathname('/english'), '/english');
  assert.equal(sanitizeSwitcherPathname('/video-cards'), '/video-cards');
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

  // DOS/Rate#4062: LocaleSwitcher attaches 0 document mousedown listeners while
  // closed and attaches/detaches cleanly on open/close.
  const originalDocument = globalThis.document;
  try {
    const docListeners = new Map<string, Set<EventListener>>();
    let docAddCount = 0;
    let docRemoveCount = 0;
    (globalThis as unknown as { document: unknown }).document = {
      addEventListener(type: string, listener: EventListener) {
        docAddCount += 1;
        let bucket = docListeners.get(type);
        if (!bucket) {
          bucket = new Set();
          docListeners.set(type, bucket);
        }
        bucket.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        docRemoveCount += 1;
        docListeners.get(type)?.delete(listener);
      },
    };

    const insideNode = {} as Node;
    const outsideNode = {} as Node;
    const container = {
      contains: (target: Node | null) => target === insideNode,
    } as unknown as Node;

    let outsideClicks = 0;
    const closedCleanup = attachLocaleSwitcherOutsideClick(
      false,
      () => container,
      () => {
        outsideClicks += 1;
      }
    );
    assert.equal(
      docAddCount,
      0,
      'Closed LocaleSwitcher must attach 0 document mousedown listeners'
    );
    assert.equal(docListeners.get('mousedown')?.size ?? 0, 0);
    assert.doesNotThrow(() => closedCleanup());

    const openCleanup = attachLocaleSwitcherOutsideClick(
      true,
      () => container,
      () => {
        outsideClicks += 1;
      }
    );
    assert.equal(docAddCount, 1);
    assert.equal(
      docListeners.get('mousedown')?.size ?? 0,
      1,
      'Open LocaleSwitcher attaches 1 document mousedown listener'
    );
    const handler = Array.from(docListeners.get('mousedown') ?? [])[0];
    assert.equal(typeof handler, 'function');
    handler?.({ target: insideNode } as unknown as MouseEvent);
    assert.equal(outsideClicks, 0, 'Click inside dropdown keeps switcher open');
    handler?.({ target: outsideNode } as unknown as MouseEvent);
    assert.equal(
      outsideClicks,
      1,
      'Click outside dropdown closes open switcher'
    );

    openCleanup();
    assert.equal(docRemoveCount, 1);
    assert.equal(
      docListeners.get('mousedown')?.size ?? 0,
      0,
      'Closing LocaleSwitcher detaches document mousedown listener cleanly'
    );

    // Throwing document listener methods must not crash.
    (globalThis as unknown as { document: unknown }).document = {
      addEventListener() {
        throw new Error('blocked addEventListener');
      },
      removeEventListener() {
        throw new Error('blocked removeEventListener');
      },
    };
    const fallbackCleanup = attachLocaleSwitcherOutsideClick(
      true,
      () => container,
      () => {}
    );
    assert.doesNotThrow(() => fallbackCleanup());
  } finally {
    if (originalDocument === undefined) {
      delete (globalThis as { document?: Document }).document;
    } else {
      (globalThis as { document: Document }).document = originalDocument;
    }
  }

  const localeSwitcherSource = readFileSync(
    new URL('../LocaleSwitcher.tsx', import.meta.url),
    'utf8'
  );
  assert.match(
    localeSwitcherSource,
    /useEffect\(\(\)\s*=>\s*\{\s*if\s*\(!isOpen\)\s*return;\s*return\s+attachLocaleSwitcherOutsideClick\(/,
    'LocaleSwitcher gates its document mousedown effect on if (!isOpen) return'
  );
  assert.doesNotMatch(
    localeSwitcherSource,
    /document\.addEventListener\(\s*['"]mousedown['"][\s\S]{0,200}\},\s*\[\s*\]\s*\)/,
    'LocaleSwitcher must not register an ungated document mousedown listener on mount'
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

  // Hydration parity (DOS/Rate#1435): server and pre-mount snapshots are null.
  assert.equal(getThemeChoiceServerSnapshot(), null);
  assert.equal(getThemeChoiceSnapshot(), null);

  const toggleHtml = renderIntl('en', React.createElement(ThemeToggle));
  assertCleanOutput(toggleHtml, 'ThemeToggle');
  assert.match(toggleHtml, /data-theme-choice="light"/);
  assert.match(toggleHtml, /data-theme-choice="dark"/);
  assert.match(toggleHtml, /data-theme-choice="system"/);
  assert.doesNotMatch(toggleHtml, /is-active/);
  assert.doesNotMatch(toggleHtml, /aria-pressed="true"/);

  const cycleHtml = renderIntl('en', React.createElement(ThemeCycleButton));
  assertCleanOutput(cycleHtml, 'ThemeCycleButton');
  assert.match(cycleHtml, /data-testid="theme-cycle"/);
  assert.doesNotMatch(cycleHtml, /data-theme-choice=/);

  // DOS/Rate#4062: ref-counted singleton theme store shares 1 readThemeChoice()
  // read and 1 listener set across dual mounts (ThemeCycleButton + ThemeToggle),
  // invokes applyThemeChoice at most once per cross-tab storage event, and
  // detaches cleanly when the last subscriber unmounts.
  const originalWindowDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'window'
  );
  const originalDocumentDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'document'
  );
  try {
    const storageMap = new Map<string, string>([[THEME_STORAGE_KEY, 'dark']]);
    let getItemCount = 0;
    let setItemCount = 0;
    let removeItemCount = 0;
    let windowAddCount = 0;
    let windowRemoveCount = 0;
    let themeChangeDispatchCount = 0;
    const windowListeners = new Map<string, Set<EventListener>>();

    let mediaMatches = false;
    let mediaAddCount = 0;
    let mediaRemoveCount = 0;
    const mediaListeners = new Set<() => void>();
    const mediaQuery = {
      get matches() {
        return mediaMatches;
      },
      addEventListener(type: string, listener: () => void) {
        if (type === 'change') {
          mediaAddCount += 1;
          mediaListeners.add(listener);
        }
      },
      removeEventListener(type: string, listener: () => void) {
        if (type === 'change') {
          mediaRemoveCount += 1;
          mediaListeners.delete(listener);
        }
      },
    };

    const htmlAttrs = new Map<string, string>();
    let setAttrCount = 0;
    const mockDocument = {
      documentElement: {
        hasAttribute: (name: string) => htmlAttrs.has(name),
        setAttribute: (name: string, value: string) => {
          setAttrCount += 1;
          htmlAttrs.set(name, value);
        },
        getAttribute: (name: string) => htmlAttrs.get(name) ?? null,
      },
    };

    const mockWindow = {
      localStorage: {
        getItem(key: string) {
          getItemCount += 1;
          return storageMap.get(key) ?? null;
        },
        setItem(key: string, value: string) {
          setItemCount += 1;
          storageMap.set(key, value);
        },
        removeItem(key: string) {
          removeItemCount += 1;
          storageMap.delete(key);
        },
      },
      matchMedia: () => mediaQuery,
      addEventListener(type: string, listener: EventListener) {
        windowAddCount += 1;
        let bucket = windowListeners.get(type);
        if (!bucket) {
          bucket = new Set();
          windowListeners.set(type, bucket);
        }
        bucket.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        windowRemoveCount += 1;
        windowListeners.get(type)?.delete(listener);
      },
      dispatchEvent(event: Event) {
        if (event.type === THEME_CHANGE_EVENT) {
          themeChangeDispatchCount += 1;
        }
        const listeners = Array.from(windowListeners.get(event.type) ?? []);
        for (const listener of listeners) {
          listener(event);
        }
        return true;
      },
    };

    Object.defineProperty(globalThis, 'window', {
      value: mockWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: mockDocument,
      configurable: true,
      writable: true,
    });

    let cycleNotifications = 0;
    let toggleNotifications = 0;

    // First mount (ThemeCycleButton): 0 -> 1 initializes singleton store.
    const unsubCycle = subscribeThemeChoice(() => {
      cycleNotifications += 1;
    });
    assert.equal(getThemeChoiceSnapshot(), 'dark');
    assert.equal(getItemCount, 1, 'First mount reads localStorage once');
    assert.equal(
      htmlAttrs.get(THEME_ATTRIBUTE),
      'dark',
      'First mount fills missing 404 fallback data-bs-theme attribute'
    );
    assert.equal(setAttrCount, 1);
    assert.equal(windowListeners.get(THEME_CHANGE_EVENT)?.size ?? 0, 1);
    assert.equal(windowListeners.get('storage')?.size ?? 0, 1);
    assert.equal(mediaListeners.size, 1);
    assert.equal(windowAddCount, 2);
    assert.equal(mediaAddCount, 1);

    // Second mount (ThemeToggle): 1 -> 2 shares singleton without extra reads/listeners.
    const unsubToggle = subscribeThemeChoice(() => {
      toggleNotifications += 1;
    });
    assert.equal(getThemeChoiceSnapshot(), 'dark');
    assert.equal(
      getItemCount,
      1,
      'Dual mount must share the single readThemeChoice() read'
    );
    assert.equal(setAttrCount, 1);
    assert.equal(windowListeners.get(THEME_CHANGE_EVENT)?.size ?? 0, 1);
    assert.equal(windowListeners.get('storage')?.size ?? 0, 1);
    assert.equal(mediaListeners.size, 1);
    assert.equal(windowAddCount, 2);
    assert.equal(mediaAddCount, 1);

    // Same-tab change notifies both mounted controls once.
    applyThemeChoice('light');
    assert.equal(getThemeChoiceSnapshot(), 'light');
    assert.equal(htmlAttrs.get(THEME_ATTRIBUTE), 'light');
    assert.equal(cycleNotifications, 1);
    assert.equal(toggleNotifications, 1);
    assert.equal(themeChangeDispatchCount, 1);

    // Unrelated cross-tab storage key is ignored completely.
    const getItemBeforeUnrelated = getItemCount;
    const setAttrBeforeUnrelated = setAttrCount;
    const dispatchBeforeUnrelated = themeChangeDispatchCount;
    mockWindow.dispatchEvent({
      type: 'storage',
      key: 'unrelated-key',
    } as unknown as Event);
    assert.equal(getItemCount, getItemBeforeUnrelated);
    assert.equal(setAttrCount, setAttrBeforeUnrelated);
    assert.equal(themeChangeDispatchCount, dispatchBeforeUnrelated);
    assert.equal(cycleNotifications, 1);
    assert.equal(toggleNotifications, 1);

    // Cross-tab storage update for THEME_STORAGE_KEY invokes applyThemeChoice once.
    storageMap.delete(THEME_STORAGE_KEY);
    const setAttrBeforeCrossTab = setAttrCount;
    const removeBeforeCrossTab = removeItemCount;
    const dispatchBeforeCrossTab = themeChangeDispatchCount;
    mockWindow.dispatchEvent({
      type: 'storage',
      key: THEME_STORAGE_KEY,
    } as unknown as Event);
    assert.equal(getThemeChoiceSnapshot(), 'system');
    assert.equal(
      setAttrCount - setAttrBeforeCrossTab,
      1,
      'Cross-tab storage event updates data-bs-theme once'
    );
    assert.equal(
      removeItemCount - removeBeforeCrossTab,
      1,
      'Cross-tab storage event invokes applyThemeChoice at most once'
    );
    assert.equal(
      themeChangeDispatchCount - dispatchBeforeCrossTab,
      1,
      'Cross-tab storage event dispatches THEME_CHANGE_EVENT once'
    );
    assert.equal(cycleNotifications, 2);
    assert.equal(toggleNotifications, 2);

    // OS matchMedia change updates data-bs-theme via the single shared listener.
    mediaMatches = true;
    const setAttrBeforeMedia = setAttrCount;
    for (const listener of Array.from(mediaListeners)) {
      listener();
    }
    assert.equal(htmlAttrs.get(THEME_ATTRIBUTE), 'dark');
    assert.equal(setAttrCount - setAttrBeforeMedia, 1);

    // Cross-tab localStorage.clear() (key === null) resets choice to system once.
    applyThemeChoice('light');
    assert.equal(getThemeChoiceSnapshot(), 'light');
    storageMap.clear();
    const dispatchBeforeClear = themeChangeDispatchCount;
    mockWindow.dispatchEvent({
      type: 'storage',
      key: null,
    } as unknown as Event);
    assert.equal(getThemeChoiceSnapshot(), 'system');
    assert.equal(themeChangeDispatchCount - dispatchBeforeClear, 1);

    // Same-value cross-tab storage event invokes applyThemeChoice once with no double notification.
    const setAttrBeforeSameValue = setAttrCount;
    const dispatchBeforeSameValue = themeChangeDispatchCount;
    const cycleBeforeSameValue = cycleNotifications;
    const toggleBeforeSameValue = toggleNotifications;
    mockWindow.dispatchEvent({
      type: 'storage',
      key: THEME_STORAGE_KEY,
    } as unknown as Event);
    assert.equal(getThemeChoiceSnapshot(), 'system');
    assert.equal(setAttrCount - setAttrBeforeSameValue, 1);
    assert.equal(themeChangeDispatchCount - dispatchBeforeSameValue, 1);
    assert.equal(cycleNotifications - cycleBeforeSameValue, 1);
    assert.equal(toggleNotifications - toggleBeforeSameValue, 1);

    // Subscriber error isolation and re-entrant unsubscribe during notification.
    let badCalls = 0;
    let skippedSiblingCalls = 0;
    let unsubSkippedSibling: (() => void) | null = null;
    const unsubBad = subscribeThemeChoice(() => {
      badCalls += 1;
      unsubSkippedSibling?.();
      throw new Error('subscriber failure');
    });
    unsubSkippedSibling = subscribeThemeChoice(() => {
      skippedSiblingCalls += 1;
    });
    const cycleBeforeThrow = cycleNotifications;
    const toggleBeforeThrow = toggleNotifications;
    applyThemeChoice('dark');
    assert.equal(badCalls, 1);
    assert.equal(
      skippedSiblingCalls,
      0,
      'Sibling unsubscribed re-entrantly during notification must be skipped'
    );
    assert.equal(cycleNotifications, cycleBeforeThrow + 1);
    assert.equal(toggleNotifications, toggleBeforeThrow + 1);
    assert.equal(setItemCount >= 1, true);

    // Partial unmount keeps listeners attached; double-unsubscribe is idempotent.
    unsubCycle();
    unsubCycle();
    unsubBad();
    assert.equal(windowListeners.get(THEME_CHANGE_EVENT)?.size ?? 0, 1);
    assert.equal(windowListeners.get('storage')?.size ?? 0, 1);
    assert.equal(mediaListeners.size, 1);
    assert.equal(getThemeChoiceSnapshot(), 'dark');

    // Final unmount (1 -> 0) detaches all window + matchMedia listeners cleanly.
    unsubToggle();
    assert.equal(windowListeners.get(THEME_CHANGE_EVENT)?.size ?? 0, 0);
    assert.equal(windowListeners.get('storage')?.size ?? 0, 0);
    assert.equal(mediaListeners.size, 0);
    assert.equal(windowRemoveCount, 2);
    assert.equal(mediaRemoveCount, 1);
    assert.equal(
      getThemeChoiceSnapshot(),
      null,
      'Snapshot resets to null after final subscriber unmounts'
    );

    // Remount after full teardown re-reads fresh storage and re-attaches cleanly.
    storageMap.set(THEME_STORAGE_KEY, 'light');
    const unsubRemount = subscribeThemeChoice(() => {});
    assert.equal(getThemeChoiceSnapshot(), 'light');
    assert.equal(windowListeners.get(THEME_CHANGE_EVENT)?.size ?? 0, 1);
    assert.equal(windowListeners.get('storage')?.size ?? 0, 1);
    assert.equal(mediaListeners.size, 1);
    unsubRemount();
    assert.equal(windowListeners.get(THEME_CHANGE_EVENT)?.size ?? 0, 0);
    assert.equal(windowListeners.get('storage')?.size ?? 0, 0);
    assert.equal(mediaListeners.size, 0);
    assert.equal(getThemeChoiceSnapshot(), null);

    // Blocked dispatchEvent fallback on cross-tab storage event still updates snapshot and notifies.
    {
      const blockedListeners = new Map<string, EventListener>();
      let blockedNotified = 0;
      storageMap.set(THEME_STORAGE_KEY, 'light');
      Object.defineProperty(globalThis, 'window', {
        value: {
          localStorage: mockWindow.localStorage,
          matchMedia: () => mediaQuery,
          addEventListener(type: string, listener: EventListener) {
            blockedListeners.set(type, listener);
          },
          removeEventListener(type: string) {
            blockedListeners.delete(type);
          },
          dispatchEvent() {
            throw new Error('blocked dispatchEvent');
          },
        },
        configurable: true,
        writable: true,
      });
      const unsubBlocked = subscribeThemeChoice(() => {
        blockedNotified += 1;
      });
      assert.equal(getThemeChoiceSnapshot(), 'light');
      storageMap.set(THEME_STORAGE_KEY, 'dark');
      blockedListeners.get('storage')?.({
        type: 'storage',
        key: THEME_STORAGE_KEY,
      } as unknown as Event);
      assert.equal(getThemeChoiceSnapshot(), 'dark');
      assert.equal(blockedNotified, 1);
      unsubBlocked();
      assert.equal(getThemeChoiceSnapshot(), null);
    }

    // Orphaned listeners left behind when removeEventListener throws must stay inert after teardown.
    {
      const orphanedListeners = new Map<string, EventListener>();
      storageMap.set(THEME_STORAGE_KEY, 'dark');
      Object.defineProperty(globalThis, 'window', {
        value: {
          localStorage: mockWindow.localStorage,
          matchMedia: () => mediaQuery,
          addEventListener(type: string, listener: EventListener) {
            orphanedListeners.set(type, listener);
          },
          removeEventListener() {
            throw new Error('blocked removeEventListener');
          },
          dispatchEvent: () => true,
        },
        configurable: true,
        writable: true,
      });
      const unsubOrphan = subscribeThemeChoice(() => {});
      assert.equal(getThemeChoiceSnapshot(), 'dark');
      unsubOrphan();
      assert.equal(getThemeChoiceSnapshot(), null);
      const setAttrBeforeOrphan = setAttrCount;
      orphanedListeners.get(THEME_CHANGE_EVENT)?.({
        type: THEME_CHANGE_EVENT,
        detail: 'light',
      } as unknown as Event);
      orphanedListeners.get('storage')?.({
        type: 'storage',
        key: THEME_STORAGE_KEY,
      } as unknown as Event);
      assert.equal(
        getThemeChoiceSnapshot(),
        null,
        'Orphaned listener must not resurrect snapshot state after teardown'
      );
      assert.equal(
        setAttrCount,
        setAttrBeforeOrphan,
        'Orphaned storage listener must not invoke applyThemeChoice after teardown'
      );
    }

    // Null window returns a safe noop without side effects.
    Object.defineProperty(globalThis, 'window', {
      value: null,
      configurable: true,
      writable: true,
    });
    const nullWindowUnsub = subscribeThemeChoice(() => {});
    assert.doesNotThrow(() => nullWindowUnsub());
    assert.equal(getThemeChoiceSnapshot(), null);

    // Atomic rollback if second window.addEventListener throws.
    let partialRemoved = 0;
    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage: mockWindow.localStorage,
        matchMedia: () => mediaQuery,
        addEventListener(type: string) {
          if (type === 'storage') {
            throw new Error('blocked storage listener');
          }
        },
        removeEventListener(type: string) {
          if (type === THEME_CHANGE_EVENT) {
            partialRemoved += 1;
          }
        },
      },
      configurable: true,
      writable: true,
    });
    const failedUnsub = subscribeThemeChoice(() => {});
    assert.equal(partialRemoved, 1);
    assert.equal(getThemeChoiceSnapshot(), null);
    assert.doesNotThrow(() => failedUnsub());
  } finally {
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (originalDocumentDesc) {
      Object.defineProperty(globalThis, 'document', originalDocumentDesc);
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
  }

  const themeToggleSource = readFileSync(
    new URL('../ThemeToggle.tsx', import.meta.url),
    'utf8'
  );
  assert.match(
    themeToggleSource,
    /useSyncExternalStore\(\s*subscribeThemeChoice,\s*getThemeChoiceSnapshot,\s*getThemeChoiceServerSnapshot\s*\)/,
    'ThemeToggle uses useSyncExternalStore backed by the singleton theme store'
  );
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
