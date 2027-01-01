import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import React from 'react';

interface RouterCall {
  readonly kind: 'replace' | 'refresh';
  readonly args: readonly unknown[];
}

interface SwitcherHarness {
  locale: string;
  pathname: string;
  states: unknown[];
  stateCursor: number;
  refs: Array<{ current: unknown }>;
  refCursor: number;
  calls: RouterCall[];
}

let activeHarness: SwitcherHarness | null = null;

function createHarness(locale: string, pathname: string): SwitcherHarness {
  return {
    locale,
    pathname,
    states: [],
    stateCursor: 0,
    refs: [],
    refCursor: 0,
    calls: [],
  };
}

function resetHarnessCursors(harness: SwitcherHarness): void {
  harness.stateCursor = 0;
  harness.refCursor = 0;
}

const mockReact = {
  ...React,
  useState<T>(initial: T | (() => T)) {
    const h = activeHarness;
    if (!h) {
      throw new Error('LocaleSwitcher mock useState called without harness');
    }
    const index = h.stateCursor;
    h.stateCursor += 1;
    if (index >= h.states.length) {
      h.states[index] =
        typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      const prev = h.states[index] as T;
      h.states[index] =
        typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
    };
    return [h.states[index] as T, setState] as const;
  },
  useRef<T>(initial: T) {
    const h = activeHarness;
    if (!h) {
      throw new Error('LocaleSwitcher mock useRef called without harness');
    }
    const index = h.refCursor;
    h.refCursor += 1;
    if (index >= h.refs.length) {
      h.refs[index] = { current: initial };
    }
    return h.refs[index] as { current: T };
  },
  useEffect() {
    if (!activeHarness) {
      throw new Error('LocaleSwitcher mock useEffect called without harness');
    }
  },
  useId() {
    if (!activeHarness) {
      throw new Error('LocaleSwitcher mock useId called without harness');
    }
    return 'locale-switcher-test';
  },
  useTransition() {
    if (!activeHarness) {
      throw new Error(
        'LocaleSwitcher mock useTransition called without harness'
      );
    }
    return [false, (fn: () => void) => fn()] as const;
  },
};

const mockNextIntl = {
  useLocale: () => activeHarness?.locale ?? 'vi',
  useTranslations: () => (key: string) => key,
};

const mockNavigation = {
  routing: { locales: ['vi', 'en'] as const },
  usePathname: () => activeHarness?.pathname ?? '/',
  useRouter: () => ({
    replace: (...args: unknown[]) => {
      activeHarness?.calls.push({ kind: 'replace', args });
    },
    refresh: () => {
      activeHarness?.calls.push({ kind: 'refresh', args: [] });
    },
  }),
};

async function loadLocaleSwitcherModule() {
  const mod = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;
  const switcherSuffix = path.join(
    'components',
    'elementary',
    'LocaleSwitcher'
  );

  mod._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    const parentFile =
      parent && typeof parent === 'object' && 'filename' in parent
        ? String((parent as { filename?: unknown }).filename ?? '')
        : '';
    if (parentFile.includes(switcherSuffix)) {
      if (req === 'react') return mockReact;
      if (req === 'next-intl') return mockNextIntl;
      if (req === '@/lib/navigation') return mockNavigation;
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    return await import('../LocaleSwitcher');
  } finally {
    mod._load = origLoad;
  }
}

interface ElementLike {
  props?: {
    children?: unknown;
    onClick?: () => void;
    'aria-expanded'?: boolean;
    'aria-pressed'?: boolean;
  };
}

function collectButtons(node: unknown, out: ElementLike[] = []): ElementLike[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectButtons(item, out);
    return out;
  }
  const el = node as ElementLike;
  if (el.props && typeof el.props.onClick === 'function') {
    out.push(el);
  }
  if (el.props?.children !== undefined) {
    collectButtons(el.props.children, out);
  }
  return out;
}

function findLocaleOptionButton(
  tree: unknown,
  label: string
): ElementLike & { props: { onClick: () => void } } {
  const matches = collectButtons(tree).filter((el) => {
    const serialized = JSON.stringify(el.props?.children ?? '');
    return serialized.includes(label);
  });
  assert.equal(matches.length, 1, `Expected one option button for "${label}"`);
  assert.equal(typeof matches[0]?.props?.onClick, 'function');
  return matches[0] as ElementLike & { props: { onClick: () => void } };
}

function renderOpenSwitcher(
  LocaleSwitcher: (props: { locale?: 'vi' | 'en' }) => React.ReactElement,
  harness: SwitcherHarness
): unknown {
  activeHarness = harness;
  resetHarnessCursors(harness);
  const closedTree = LocaleSwitcher({ locale: harness.locale as 'vi' | 'en' });
  const trigger = collectButtons(closedTree)[0];
  assert.equal(typeof trigger?.props?.onClick, 'function');
  trigger!.props!.onClick!();
  assert.equal(harness.states[0], true, 'Trigger click must open dropdown');

  resetHarnessCursors(harness);
  return LocaleSwitcher({ locale: harness.locale as 'vi' | 'en' });
}

describe('LocaleSwitcher sanitization and handleSelect (DOS/Rate#7112)', async () => {
  const { LocaleSwitcher, sanitizeSwitcherLocale, sanitizeSwitcherPathname } =
    await loadLocaleSwitcherModule();

  const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'document'
  );
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'window'
  );

  afterEach(() => {
    activeHarness = null;
    if (originalDocumentDescriptor) {
      Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  function installGlobals(options: {
    readonly search?: string;
    readonly onCookieWrite?: (value: string) => void;
    readonly throwOnCookieWrite?: boolean;
  }): void {
    const fakeDocument = {};
    Object.defineProperty(fakeDocument, 'cookie', {
      configurable: true,
      get: () => '',
      set: (value: string) => {
        if (options.throwOnCookieWrite) {
          throw new Error('cookies blocked');
        }
        options.onCookieWrite?.(value);
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: fakeDocument,
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { search: options.search ?? '' } },
    });
  }

  it('sanitizeSwitcherLocale normalizes valid values and falls back for unsupported input', () => {
    assert.equal(sanitizeSwitcherLocale('vi'), 'vi');
    assert.equal(sanitizeSwitcherLocale('en'), 'en');
    assert.equal(sanitizeSwitcherLocale('  EN\t\n '), 'en');
    assert.equal(sanitizeSwitcherLocale('  Vi\u0000\uD800  '), 'vi');
    assert.equal(sanitizeSwitcherLocale('fr', 'en'), 'en');
    assert.equal(sanitizeSwitcherLocale('cs', 'vi'), 'vi');
    assert.equal(sanitizeSwitcherLocale('__proto__', 'en'), 'en');
    assert.equal(sanitizeSwitcherLocale('constructor', 'vi'), 'vi');
    assert.equal(sanitizeSwitcherLocale(123, 'en'), 'en');
    assert.equal(
      sanitizeSwitcherLocale('invalid', 'unsupported' as unknown as 'vi'),
      'vi'
    );
  });

  it('sanitizeSwitcherPathname strips locale prefixes and blocks open redirects, backslashes, and control chars', () => {
    assert.equal(sanitizeSwitcherPathname('/en/faq'), '/faq');
    assert.equal(sanitizeSwitcherPathname('/vi/faq'), '/faq');
    assert.equal(sanitizeSwitcherPathname('/cs/faq'), '/faq');
    assert.equal(sanitizeSwitcherPathname('/EN/smartphones'), '/smartphones');
    assert.equal(sanitizeSwitcherPathname('/en/vi/faq'), '/faq');
    assert.equal(sanitizeSwitcherPathname('/en'), '/');
    assert.equal(sanitizeSwitcherPathname('/en/'), '/');
    assert.equal(sanitizeSwitcherPathname('/en//evil.com'), '/evil.com');
    assert.equal(sanitizeSwitcherPathname('//evil.com'), '/');
    assert.equal(sanitizeSwitcherPathname('//evil.com/path'), '/');
    assert.equal(sanitizeSwitcherPathname('/\\evil.com'), '/');
    assert.equal(sanitizeSwitcherPathname('https://evil.com'), '/');
    assert.equal(
      sanitizeSwitcherPathname('/faq\u0000\u0007\uD800?x=1#top'),
      '/faq'
    );
    assert.equal(sanitizeSwitcherPathname(''), '/');
    assert.equal(sanitizeSwitcherPathname(null), '/');
  });

  it('handleSelect writes NEXT_LOCALE cookie and replaces with stripped canonical pathname and sanitized query', () => {
    const writtenCookies: string[] = [];
    installGlobals({
      search: '?q=pixel&sort=price',
      onCookieWrite: (cookie) => writtenCookies.push(cookie),
    });

    const harness = createHarness('vi', '/vi/faq');
    const openTree = renderOpenSwitcher(LocaleSwitcher, harness);
    const englishOption = findLocaleOptionButton(openTree, 'English');

    englishOption.props.onClick();

    assert.equal(harness.states[0], false, 'Dropdown closes after selection');
    assert.deepEqual(writtenCookies, [
      'NEXT_LOCALE=en; path=/; max-age=31536000; SameSite=Lax',
    ]);
    assert.deepEqual(harness.calls, [
      { kind: 'replace', args: ['/faq?q=pixel&sort=price'] },
      { kind: 'refresh', args: [] },
    ]);
  });

  it('handleSelect sanitizes open-redirect pathnames before navigating', () => {
    const writtenCookies: string[] = [];
    installGlobals({
      onCookieWrite: (cookie) => writtenCookies.push(cookie),
    });

    const harness = createHarness('en', '//evil.com');
    const openTree = renderOpenSwitcher(LocaleSwitcher, harness);
    const viOption = findLocaleOptionButton(openTree, 'Tiếng Việt');

    viOption.props.onClick();

    assert.equal(harness.states[0], false);
    assert.deepEqual(writtenCookies, [
      'NEXT_LOCALE=vi; path=/; max-age=31536000; SameSite=Lax',
    ]);
    assert.deepEqual(harness.calls, [
      { kind: 'replace', args: ['/'] },
      { kind: 'refresh', args: [] },
    ]);
  });

  it('handleSelect falls back to locale-prefixed router.replace when cookie write throws', () => {
    installGlobals({ throwOnCookieWrite: true });

    const harness = createHarness('en', '/en/faq');
    const openTree = renderOpenSwitcher(LocaleSwitcher, harness);
    const viOption = findLocaleOptionButton(openTree, 'Tiếng Việt');

    viOption.props.onClick();

    assert.equal(harness.states[0], false);
    assert.deepEqual(harness.calls, [
      { kind: 'replace', args: ['/faq', { locale: 'vi' }] },
      { kind: 'refresh', args: [] },
    ]);
  });

  it('handleSelect is a no-op except closing the menu when selecting the active locale', () => {
    const writtenCookies: string[] = [];
    installGlobals({
      search: '?keep=1',
      onCookieWrite: (cookie) => writtenCookies.push(cookie),
    });

    const harness = createHarness('vi', '/vi/faq');
    const openTree = renderOpenSwitcher(LocaleSwitcher, harness);
    const viOption = findLocaleOptionButton(openTree, 'Tiếng Việt');

    viOption.props.onClick();

    assert.equal(harness.states[0], false, 'Dropdown still closes');
    assert.deepEqual(writtenCookies, []);
    assert.deepEqual(harness.calls, []);
  });
});
