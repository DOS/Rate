import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { contentLang, isVietnamese } from '../content-lang';
import { normalizeRateLocale } from '../rate-i18n';
import { trimOuterChars, trimTrailingChars } from '../string-trim';
import {
  applyThemeChoice,
  followSystemTheme,
  readThemeChoice,
  resolveTheme,
  THEME_ATTRIBUTE,
  THEME_CHANGE_EVENT,
  THEME_INIT_SCRIPT,
  THEME_INIT_SCRIPT_HASH,
  THEME_STORAGE_KEY,
  type ThemeChoice,
} from '../theme';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

function withGlobalProp<T>(
  key: 'window' | 'document' | 'CustomEvent',
  value: unknown,
  fn: () => T
): T {
  const hadOwn = Object.hasOwn(globalThis, key);
  const prev = hadOwn
    ? Object.getOwnPropertyDescriptor(globalThis, key)
    : undefined;
  defineRaw(globalThis, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: true,
  });
  try {
    return fn();
  } finally {
    if (hadOwn && prev) {
      defineRaw(globalThis, key, prev);
    } else {
      delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

function withPollutedObjectPrototype<T>(fn: () => T): T {
  const keys = [
    'get',
    'set',
    'value',
    'detail',
    'bubbles',
    'cancelable',
    'composed',
    'matches',
    'localStorage',
    'matchMedia',
    'documentElement',
    '0',
    'length',
  ];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    defineRaw(Object.prototype, key, {
      get() {
        throw new Error(`Object.prototype.${key} getter touched`);
      },
      set() {
        throw new Error(`Object.prototype.${key} setter touched`);
      },
      configurable: true,
      enumerable: false,
    });
  }
  try {
    return fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        defineRaw(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

describe('theme, content-lang, rate-i18n, and string-trim guards (DOS/Rate#3182)', () => {
  it('stays client-safe (zero node:* imports), dash-clean, and preserves THEME_INIT_SCRIPT hash', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../theme.ts',
      '../content-lang.ts',
      '../rate-i18n.ts',
      '../string-trim.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(
        src,
        /['"]node:/,
        `${rel} must not import any node:* module`
      );
      assert.equal(
        src.includes('\u2014'),
        false,
        `${rel} must not contain em-dash`
      );
      assert.equal(
        src.includes('\u2013'),
        false,
        `${rel} must not contain en-dash`
      );
      assert.equal(
        src.includes('&mdash;'),
        false,
        `${rel} must not contain &mdash;`
      );
    }

    const expectedHash = `'sha256-${createHash('sha256').update(THEME_INIT_SCRIPT).digest('base64')}'`;
    assert.equal(THEME_INIT_SCRIPT_HASH, expectedHash);
  });

  it('handles normal browser flows for theme helpers', () => {
    const storageMap = new Map<string, string>();
    const attrs = new Map<string, string>();
    const dispatched: { type: string; detail: unknown }[] = [];
    const listeners = new Set<() => void>();
    let darkMatches = true;

    const mockMediaQuery = {
      get matches() {
        return darkMatches;
      },
      addEventListener(event: string, listener: () => void) {
        if (event === 'change') listeners.add(listener);
      },
      removeEventListener(event: string, listener: () => void) {
        if (event === 'change') listeners.delete(listener);
      },
    };

    class MockCustomEvent<T> {
      readonly type: string;
      readonly detail: T | undefined;
      constructor(type: string, init?: CustomEventInit<T>) {
        this.type = type;
        this.detail = init?.detail;
      }
    }

    const mockWindow = {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, v);
        },
        removeItem: (k: string) => {
          storageMap.delete(k);
        },
      },
      matchMedia: () => mockMediaQuery,
      dispatchEvent: (ev: { type: string; detail: unknown }) => {
        dispatched.push(ev);
        return true;
      },
    };

    const mockDocument = {
      documentElement: {
        setAttribute: (k: string, v: string) => {
          attrs.set(k, v);
        },
      },
    };

    withGlobalProp('window', mockWindow, () =>
      withGlobalProp('document', mockDocument, () =>
        withGlobalProp('CustomEvent', MockCustomEvent, () => {
          assert.equal(readThemeChoice(), 'system');
          assert.equal(resolveTheme('system'), 'dark');
          assert.equal(resolveTheme('light'), 'light');
          assert.equal(resolveTheme('dark'), 'dark');

          applyThemeChoice('dark');
          assert.equal(attrs.get(THEME_ATTRIBUTE), 'dark');
          assert.equal(storageMap.get(THEME_STORAGE_KEY), 'dark');
          assert.equal(readThemeChoice(), 'dark');
          assert.equal(dispatched.length, 1);
          assert.equal(dispatched[0]?.type, THEME_CHANGE_EVENT);
          assert.equal(dispatched[0]?.detail, 'dark');

          applyThemeChoice('system');
          assert.equal(attrs.get(THEME_ATTRIBUTE), 'dark');
          assert.equal(storageMap.has(THEME_STORAGE_KEY), false);
          assert.equal(readThemeChoice(), 'system');

          let currentChoice: ThemeChoice = 'system';
          const unsubscribe = followSystemTheme(() => currentChoice);
          assert.equal(listeners.size, 1);
          darkMatches = false;
          for (const fn of listeners) fn();
          assert.equal(attrs.get(THEME_ATTRIBUTE), 'light');

          currentChoice = 'dark';
          darkMatches = true;
          for (const fn of listeners) fn();
          assert.equal(attrs.get(THEME_ATTRIBUTE), 'light');

          unsubscribe();
          assert.equal(listeners.size, 0);
        })
      )
    );
  });

  it('survives missing globals, throwing localStorage/matchMedia/DOM/dispatchEvent, and revoked Proxies in theme.ts', () => {
    // Missing window and document (SSR / Node)
    assert.equal(readThemeChoice(), 'system');
    assert.equal(resolveTheme('system'), 'light');
    assert.equal(resolveTheme('dark'), 'dark');
    assert.doesNotThrow(() => applyThemeChoice('dark'));
    assert.doesNotThrow(() => applyThemeChoice('system'));
    const ssrUnsub = followSystemTheme(() => 'system');
    assert.doesNotThrow(() => ssrUnsub());

    // Unsafe keys and invalid runtime values
    for (const bad of [
      '__proto__',
      'constructor',
      'prototype',
      null,
      undefined,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      new Date(),
      new Map(),
      new Set(),
      new RegExp('dark'),
      new String('dark'),
    ]) {
      assert.equal(resolveTheme(bad as unknown as ThemeChoice), 'light');
      assert.doesNotThrow(() =>
        applyThemeChoice(bad as unknown as ThemeChoice)
      );
    }

    // Revoked proxies
    const revokedChoice = Proxy.revocable({}, {});
    revokedChoice.revoke();
    assert.equal(
      resolveTheme(revokedChoice.proxy as unknown as ThemeChoice),
      'light'
    );
    assert.doesNotThrow(() =>
      applyThemeChoice(revokedChoice.proxy as unknown as ThemeChoice)
    );

    const revokedWindow = Proxy.revocable({}, {});
    revokedWindow.revoke();
    const revokedDocument = Proxy.revocable({}, {});
    revokedDocument.revoke();
    withGlobalProp('window', revokedWindow.proxy, () =>
      withGlobalProp('document', revokedDocument.proxy, () => {
        assert.equal(readThemeChoice(), 'system');
        assert.equal(resolveTheme('system'), 'light');
        assert.doesNotThrow(() => applyThemeChoice('dark'));
        const unsub = followSystemTheme(() => 'system');
        assert.doesNotThrow(() => unsub());
      })
    );

    // Throwing getters and methods on window/document/mediaQuery
    const listeners: (() => void)[] = [];
    const throwingWindow = {
      get localStorage() {
        throw new Error('SecurityError: storage denied');
      },
      matchMedia() {
        return {
          get matches() {
            throw new Error('matches getter threw');
          },
          addEventListener(_ev: string, fn: () => void) {
            listeners.push(fn);
          },
          removeEventListener() {
            throw new Error('removeEventListener threw');
          },
        };
      },
      dispatchEvent() {
        throw new Error('dispatchEvent threw');
      },
    };
    const throwingDocument = {
      get documentElement() {
        throw new Error('documentElement getter threw');
      },
    };
    withGlobalProp('window', throwingWindow, () =>
      withGlobalProp('document', throwingDocument, () => {
        assert.equal(readThemeChoice(), 'system');
        assert.equal(resolveTheme('system'), 'light');
        assert.doesNotThrow(() => applyThemeChoice('dark'));
        assert.doesNotThrow(() => applyThemeChoice('system'));
        const unsub = followSystemTheme(() => {
          throw new Error('getChoice threw');
        });
        assert.equal(listeners.length, 1);
        assert.doesNotThrow(() => listeners[0]?.());
        assert.doesNotThrow(() => unsub());
      })
    );

    // Non-function getChoice
    const badCbUnsub = followSystemTheme(null as unknown as () => ThemeChoice);
    assert.doesNotThrow(() => badCbUnsub());
  });

  it('resists Object.prototype throwing getters/setters across all 4 modules', () => {
    const dispatched: unknown[] = [];
    class NullProtoSafeEvent<T> {
      readonly type: string;
      readonly detail: T | undefined;
      constructor(type: string, init?: CustomEventInit<T>) {
        this.type = type;
        this.detail = init?.detail;
      }
    }
    const mockMediaQuery = Object.assign(Object.create(null), {
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    const mockWindow = Object.assign(Object.create(null), {
      localStorage: Object.assign(Object.create(null), {
        getItem: () => 'dark',
        setItem: () => {},
        removeItem: () => {},
      }),
      matchMedia: () => mockMediaQuery,
      dispatchEvent: (ev: unknown) => {
        defineRaw(dispatched, dispatched.length, {
          value: ev,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        return true;
      },
    });
    const mockDocument = Object.assign(Object.create(null), {
      documentElement: Object.assign(Object.create(null), {
        setAttribute: () => {},
      }),
    });
    const getSystemChoice = (): ThemeChoice => 'system';

    withGlobalProp('window', mockWindow, () =>
      withGlobalProp('document', mockDocument, () =>
        withGlobalProp('CustomEvent', NullProtoSafeEvent, () =>
          withPollutedObjectPrototype(() => {
            assert.equal(readThemeChoice(), 'dark');
            assert.equal(resolveTheme('system'), 'dark');
            applyThemeChoice('light');
            assert.equal(dispatched.length, 1);
            const unsub = followSystemTheme(getSystemChoice);
            unsub();

            assert.equal(isVietnamese('Sạc nhanh 35W'), true);
            assert.equal(isVietnamese('Titanium Black'), false);
            assert.equal(contentLang('Sạc nhanh 35W', 'en'), 'vi');
            assert.equal(contentLang('Sạc nhanh 35W', 'vi-VN'), undefined);

            assert.equal(normalizeRateLocale('en-US'), 'en');
            assert.equal(normalizeRateLocale('cs_CZ'), 'cs');
            assert.equal(normalizeRateLocale('__proto__'), 'vi');
            assert.equal(normalizeRateLocale('constructor'), 'vi');
            assert.equal(normalizeRateLocale('prototype'), 'vi');

            assert.equal(trimOuterChars('///abc///', '/'), 'abc');
            assert.equal(trimTrailingChars('abc///', '/'), 'abc');
          })
        )
      )
    );
  });

  it('handles revoked Proxies, non-plain instances, and -0/non-finite numbers in content-lang, rate-i18n, and string-trim', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const exoticValues: unknown[] = [
      revoked.proxy,
      null,
      undefined,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      new Date(),
      new Map(),
      new Set(),
      new RegExp('vi'),
      new String('en-US'),
      Object.create(null),
      { toString: () => 'en' },
    ];

    for (const v of exoticValues) {
      assert.equal(isVietnamese(v as string), false);
      assert.equal(contentLang(v as string, 'en'), undefined);
      assert.equal(contentLang('Đen', v as string), 'vi');
      assert.equal(normalizeRateLocale(v as string), 'vi');
      assert.equal(trimOuterChars(v as string, '/'), '');
      assert.equal(trimOuterChars('///a///', v as string), '///a///');
      assert.equal(trimTrailingChars(v as string, '/'), '');
      assert.equal(trimTrailingChars('///a///', v as string), '///a///');
    }
  });

  it('never scans holes of huge sparse arrays (createHoleWatch)', () => {
    const watch = createHoleWatch();
    const sparse = new Array<unknown>(10_000_000);
    sparse[0] = 'en-US';
    sparse[9_999_999] = 'Đen';
    const tracked = watch.track(sparse);

    assert.equal(isVietnamese(tracked as unknown as string), false);
    assert.equal(contentLang(tracked as unknown as string, 'en'), undefined);
    assert.equal(contentLang('Đen', tracked as unknown as string), 'vi');
    assert.equal(normalizeRateLocale(tracked as unknown as string), 'vi');
    assert.equal(trimOuterChars(tracked as unknown as string, '/'), '');
    assert.equal(
      trimOuterChars('///a///', tracked as unknown as string),
      '///a///'
    );
    assert.equal(trimTrailingChars(tracked as unknown as string, '/'), '');
    assert.equal(
      trimTrailingChars('///a///', tracked as unknown as string),
      '///a///'
    );
    assert.equal(resolveTheme(tracked as unknown as ThemeChoice), 'light');
    assert.doesNotThrow(() =>
      applyThemeChoice(tracked as unknown as ThemeChoice)
    );

    watch.assertNoHoleScan();
  });

  it('sanitizes lone UTF-16 surrogates and never splits valid surrogate pairs', () => {
    // content-lang
    assert.equal(isVietnamese('Đ\uD800en'), true);
    assert.equal(isVietnamese('\uD800\uDC00'), false);
    assert.equal(isVietnamese('\uD800'), false);
    assert.equal(isVietnamese('\uDC00'), false);
    // Slicing at MAX_CONTENT_LANG_LEN=4000 across a surrogate pair
    assert.equal(isVietnamese(`${'a'.repeat(3999)}😀`), false);
    assert.equal(contentLang('Đ\uD800en', '\uD800vi-VN'), undefined);
    assert.equal(contentLang('Đ\uD800en', '\uDC00en-US'), 'vi');
    assert.equal(contentLang('Đen', `${' '.repeat(200)}vi`), 'vi');

    // rate-i18n
    assert.equal(normalizeRateLocale('\uD800en-US'), 'en');
    assert.equal(normalizeRateLocale('\uDC00cs_CZ'), 'cs');
    assert.equal(normalizeRateLocale('\uD800'), 'vi');
    assert.equal(normalizeRateLocale(`${'en-'.repeat(500)}US`), 'en');

    // string-trim
    const out1 = trimOuterChars('///\uD800abc\uDC00///', '/');
    assert.equal(out1, 'abc');
    assert.equal(LONE_SURROGATE_RE.test(out1), false);

    const out2 = trimTrailingChars('abc\uD800///', '/');
    assert.equal(out2, 'abc');
    assert.equal(LONE_SURROGATE_RE.test(out2), false);

    // Valid surrogate pair must not be split when char is a surrogate code unit
    const emoji = '😀';
    assert.equal(trimOuterChars(emoji, '\uD83D'), emoji);
    assert.equal(trimOuterChars(emoji, '\uDE00'), emoji);
    assert.equal(trimTrailingChars(emoji, '\uDE00'), emoji);
    assert.equal(trimOuterChars(`///${emoji}///`, '/'), emoji);
    assert.equal(trimTrailingChars(`${emoji}///`, '/'), emoji);
  });

  it('uses stateless regexes across consecutive calls', () => {
    for (let i = 0; i < 10; i++) {
      assert.equal(isVietnamese('Sạc nhanh 35W'), true);
      assert.equal(isVietnamese('Titanium Black'), false);
      assert.equal(contentLang('Sạc nhanh 35W', 'en'), 'vi');
      assert.equal(contentLang('Sạc nhanh 35W', 'vi'), undefined);
      assert.equal(normalizeRateLocale('en-GB'), 'en');
      assert.equal(normalizeRateLocale('cs-CZ'), 'cs');
      assert.equal(normalizeRateLocale('fr-FR'), 'vi');
      assert.equal(trimOuterChars('///\uD800ok///', '/'), 'ok');
      assert.equal(trimTrailingChars('ok\uDC00///', '/'), 'ok');
    }
  });
});
