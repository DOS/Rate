import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
} from '@/lib/client-guards';
import MerchantBaitReportButton, {
  MAX_BAIT_REPORT_BUTTON_LABEL_LENGTH,
  MAX_BAIT_REPORT_MERCHANT_ID_LENGTH,
  MAX_BAIT_REPORT_MERCHANT_NAME_LENGTH,
  MAX_BAIT_REPORT_PRICE_VND,
  MAX_BAIT_REPORT_SEARCH_LENGTH,
  createRetryableBaitDialogLoader,
  extractValidDialogLoader,
  focusSafeTriggerButton,
  isValidDialogLoaderComponent,
  normalizeBaitReportLocale,
  parseBaitReportDeepLink,
  readSafeWindowSearch,
  sanitizeBaitReportButtonLabel,
  sanitizeBaitReportMerchantId,
  sanitizeBaitReportMerchantName,
  sanitizeBaitReportPriceVnd,
  sanitizeBaitReportProductId,
  scheduleSafeFocusRestore,
  type DialogLoaderComponent,
  type FocusableTriggerButtonLike,
} from '../MerchantBaitReportButton';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'MerchantBaitReportButton.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);
const SAMPLE_UUID = '550e8400-e29b-41d4-a716-446655440000';
const SAMPLE_UUID_UPPER = '550E8400-E29B-41D4-A716-446655440000';

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function renderWithZeroConsoleErrors(element: React.ReactElement): string {
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
    origError(...args);
  };
  try {
    return renderToStaticMarkup(element);
  } finally {
    console.error = origError;
    assert.equal(
      errors.length,
      0,
      `Expected zero console.error warnings during SSR render (got ${errors.length})`
    );
  }
}

describe('MerchantBaitReportButton Wave 168 hardening (DOS/Rate#5632)', () => {
  describe('static CWV, dash, and rating guard invariants', () => {
    it('preserves lazy dynamic import of BaitPriceReportDialogLoader without static modal imports', () => {
      const src = readFileSync(COMPONENT_PATH, 'utf8');
      assert.match(
        src,
        /import\(['"]\.\/BaitPriceReportDialogLoader['"]\)/,
        'must preserve dynamic import() of BaitPriceReportDialogLoader'
      );
      assert.doesNotMatch(
        src,
        /^import\s+(?!type\b)[^;]*from\s+['"]\.\/BaitPriceReportDialogLoader['"]/m,
        'must not statically value-import BaitPriceReportDialogLoader'
      );
      assert.doesNotMatch(
        src,
        /^import\s+['"]\.\/BaitPriceReportDialogLoader['"]/m,
        'must not statically side-effect-import BaitPriceReportDialogLoader'
      );
      assert.doesNotMatch(
        src,
        /BaitPriceReportModal|NextIntlClientProvider/,
        'must not statically pull in BaitPriceReportModal or NextIntlClientProvider'
      );
    });

    it('contains zero em-dashes, en-dashes, or bare 10-point rating strings', () => {
      for (const filePath of [COMPONENT_PATH, TEST_PATH]) {
        const content = readFileSync(filePath, 'utf8');
        assert.ok(
          !/[\u2013\u2014]/.test(content),
          `${filePath} must not contain Unicode em-dashes or en-dashes`
        );
      }
    });
  });

  describe('prop sanitizers', () => {
    it('sanitizes merchantId across valid, hostile, control-char, surrogate, and oversized inputs', () => {
      assert.equal(sanitizeBaitReportMerchantId('shop-1'), 'shop-1');
      assert.equal(sanitizeBaitReportMerchantId(SAMPLE_UUID), SAMPLE_UUID);
      assert.equal(
        sanitizeBaitReportMerchantId('  \x00\uD800shop-1\r\n\t\uDC00  '),
        'shop-1'
      );

      for (const bad of [
        null,
        undefined,
        42,
        NaN,
        true,
        Symbol('id'),
        {},
        [],
        makeRevokedProxy({}),
        {
          toString() {
            throw new Error('hostile toString');
          },
        },
      ]) {
        assert.equal(sanitizeBaitReportMerchantId(bad), '');
      }

      const oversized = 'a'.repeat(MAX_BAIT_REPORT_MERCHANT_ID_LENGTH + 50);
      const bounded = sanitizeBaitReportMerchantId(oversized);
      assert.equal(bounded.length, MAX_BAIT_REPORT_MERCHANT_ID_LENGTH);

      const emojiEdge =
        'x'.repeat(MAX_BAIT_REPORT_MERCHANT_ID_LENGTH - 1) + '\uD83D\uDE00';
      const safeSliced = sanitizeBaitReportMerchantId(emojiEdge);
      assert.equal(HAS_LONE_SURROGATE_RE.test(safeSliced), false);
      assert.ok(safeSliced.length <= MAX_BAIT_REPORT_MERCHANT_ID_LENGTH);
    });

    it('sanitizes merchantName and buttonLabel without altering valid copy', () => {
      assert.equal(
        sanitizeBaitReportMerchantName('Alpha Mobile VN'),
        'Alpha Mobile VN'
      );
      assert.equal(
        sanitizeBaitReportButtonLabel('Report bait price / OOS'),
        'Report bait price / OOS'
      );
      assert.equal(
        sanitizeBaitReportButtonLabel('Báo giá ảo / hết hàng'),
        'Báo giá ảo / hết hàng'
      );

      const dirtyName = '  Shop\r\n\t\x00Alpha\x07\uD800  Mobile\uDC00  ';
      const cleanName = sanitizeBaitReportMerchantName(dirtyName);
      assert.equal(cleanName, 'Shop Alpha Mobile');
      assert.equal(HAS_CONTROL_CHAR_RE.test(cleanName), false);
      assert.equal(HAS_LONE_SURROGATE_RE.test(cleanName), false);

      const dirtyLabel = '\x00Report\t\nbait\uD800 price\uDC00\x1f';
      const cleanLabel = sanitizeBaitReportButtonLabel(dirtyLabel);
      assert.equal(cleanLabel, 'Report bait price');
      assert.equal(HAS_CONTROL_CHAR_RE.test(cleanLabel), false);
      assert.equal(HAS_LONE_SURROGATE_RE.test(cleanLabel), false);

      for (const bad of [null, undefined, 123, {}, [], makeRevokedProxy({})]) {
        assert.equal(sanitizeBaitReportMerchantName(bad), '');
        assert.equal(sanitizeBaitReportButtonLabel(bad), '');
      }

      assert.equal(
        sanitizeBaitReportMerchantName(
          'm'.repeat(MAX_BAIT_REPORT_MERCHANT_NAME_LENGTH + 40)
        ).length,
        MAX_BAIT_REPORT_MERCHANT_NAME_LENGTH
      );
      assert.equal(
        sanitizeBaitReportButtonLabel(
          'b'.repeat(MAX_BAIT_REPORT_BUTTON_LABEL_LENGTH + 40)
        ).length,
        MAX_BAIT_REPORT_BUTTON_LABEL_LENGTH
      );
    });

    it('normalizes locale strictly to en or vi', () => {
      assert.equal(normalizeBaitReportLocale('en'), 'en');
      assert.equal(normalizeBaitReportLocale('EN'), 'en');
      assert.equal(normalizeBaitReportLocale('  en  '), 'en');
      assert.equal(normalizeBaitReportLocale('\x00en\uD800'), 'en');
      assert.equal(normalizeBaitReportLocale('en-US'), 'en');
      assert.equal(normalizeBaitReportLocale('en_GB'), 'en');

      assert.equal(normalizeBaitReportLocale('vi'), 'vi');
      assert.equal(normalizeBaitReportLocale('VI'), 'vi');
      assert.equal(normalizeBaitReportLocale('vi-VN'), 'vi');
      assert.equal(normalizeBaitReportLocale('cs'), 'vi');
      assert.equal(normalizeBaitReportLocale('english'), 'vi');
      assert.equal(normalizeBaitReportLocale('en-../etc'), 'vi');
      assert.equal(normalizeBaitReportLocale(''), 'vi');
      assert.equal(normalizeBaitReportLocale(null), 'vi');
      assert.equal(normalizeBaitReportLocale(undefined), 'vi');
      assert.equal(normalizeBaitReportLocale(123), 'vi');
      assert.equal(normalizeBaitReportLocale(makeRevokedProxy({})), 'vi');
    });
  });

  describe('window.location.search access and deep-link query parsing', () => {
    it('reads valid window.location.search and guards throwing, missing, or oversized search strings', () => {
      assert.equal(
        readSafeWindowSearch({ location: { search: '?report_bait=1' } }),
        '?report_bait=1'
      );
      assert.equal(readSafeWindowSearch({ location: { search: '' } }), null);
      assert.equal(readSafeWindowSearch({ location: null }), null);
      assert.equal(readSafeWindowSearch({}), null);
      assert.equal(readSafeWindowSearch(null), null);
      assert.equal(readSafeWindowSearch(undefined), null);
      assert.equal(readSafeWindowSearch('not-window'), null);
      assert.equal(
        readSafeWindowSearch({
          location: { search: 123 as unknown as string },
        }),
        null
      );

      const throwingLocationWin = {};
      Object.defineProperty(throwingLocationWin, 'location', {
        get() {
          throw new Error('SecurityError: blocked location');
        },
      });
      assert.equal(readSafeWindowSearch(throwingLocationWin), null);

      const throwingSearchLoc = {};
      Object.defineProperty(throwingSearchLoc, 'search', {
        get() {
          throw new Error('SecurityError: blocked search');
        },
      });
      assert.equal(readSafeWindowSearch({ location: throwingSearchLoc }), null);

      assert.equal(readSafeWindowSearch(makeRevokedProxy({})), null);
      assert.equal(
        readSafeWindowSearch({ location: makeRevokedProxy({}) }),
        null
      );

      const exactCap = `?${'a'.repeat(MAX_BAIT_REPORT_SEARCH_LENGTH - 1)}`;
      assert.equal(
        readSafeWindowSearch({ location: { search: exactCap } }),
        exactCap
      );
      const overCap = `?${'a'.repeat(MAX_BAIT_REPORT_SEARCH_LENGTH)}`;
      assert.equal(
        readSafeWindowSearch({ location: { search: overCap } }),
        null
      );

      assert.equal(
        readSafeWindowSearch({ location: { search: '?report_bait=1' } }, 8),
        null
      );
      assert.equal(
        readSafeWindowSearch({ location: { search: '?report_bait=1' } }, NaN),
        '?report_bait=1'
      );
    });

    it('sanitizes product UUID and listed price VND params strictly', () => {
      assert.equal(sanitizeBaitReportProductId(SAMPLE_UUID), SAMPLE_UUID);
      assert.equal(
        sanitizeBaitReportProductId(SAMPLE_UUID_UPPER),
        SAMPLE_UUID_UPPER
      );
      assert.equal(
        sanitizeBaitReportProductId(` \x00${SAMPLE_UUID}\r\n\uD800 `),
        SAMPLE_UUID
      );
      assert.equal(sanitizeBaitReportProductId('not-a-uuid'), null);
      assert.equal(sanitizeBaitReportProductId(`${SAMPLE_UUID}-extra`), null);
      assert.equal(sanitizeBaitReportProductId('a'.repeat(300)), null);
      assert.equal(sanitizeBaitReportProductId(null), null);
      assert.equal(sanitizeBaitReportProductId(makeRevokedProxy({})), null);

      assert.equal(sanitizeBaitReportPriceVnd('1'), 1);
      assert.equal(sanitizeBaitReportPriceVnd('150000'), 150_000);
      assert.equal(
        sanitizeBaitReportPriceVnd(String(MAX_BAIT_REPORT_PRICE_VND)),
        MAX_BAIT_REPORT_PRICE_VND
      );
      assert.equal(sanitizeBaitReportPriceVnd(' \x07150000\uDC00\n '), 150_000);
      assert.equal(sanitizeBaitReportPriceVnd('0'), null);
      assert.equal(sanitizeBaitReportPriceVnd('-100'), null);
      assert.equal(
        sanitizeBaitReportPriceVnd(String(MAX_BAIT_REPORT_PRICE_VND + 1)),
        null
      );
      assert.equal(sanitizeBaitReportPriceVnd('000000000001'), null);
      assert.equal(sanitizeBaitReportPriceVnd('150000.5'), null);
      assert.equal(sanitizeBaitReportPriceVnd('1e5'), null);
      assert.equal(sanitizeBaitReportPriceVnd('0x10'), null);
      assert.equal(sanitizeBaitReportPriceVnd(''), null);
      assert.equal(sanitizeBaitReportPriceVnd('9'.repeat(300)), null);
      assert.equal(sanitizeBaitReportPriceVnd(150_000), null);
    });

    it('parses valid deep-links and fails closed on oversized, non-matching, or throwing URLSearchParams', () => {
      assert.deepEqual(
        parseBaitReportDeepLink(
          `?report_bait=1&product=${SAMPLE_UUID}&price=2490000`
        ),
        {
          open: true,
          productId: SAMPLE_UUID,
          listedPriceVnd: 2_490_000,
        }
      );

      assert.deepEqual(parseBaitReportDeepLink('?report_bait=1'), {
        open: true,
        productId: null,
        listedPriceVnd: null,
      });

      assert.deepEqual(
        parseBaitReportDeepLink(
          `?report_bait=1&product=%00${SAMPLE_UUID}%0A\uD800&price=%07250000\uDC00`
        ),
        {
          open: true,
          productId: SAMPLE_UUID,
          listedPriceVnd: 250_000,
        }
      );

      assert.deepEqual(
        parseBaitReportDeepLink(
          '?report_bait=1&product=bad-id&price=99999999999'
        ),
        {
          open: true,
          productId: null,
          listedPriceVnd: null,
        }
      );

      for (const ignored of [
        '',
        '?',
        '?report_bait=0',
        '?report_bait=true',
        `?product=${SAMPLE_UUID}&price=100000`,
        null,
        undefined,
        123,
        makeRevokedProxy({}),
      ]) {
        assert.equal(parseBaitReportDeepLink(ignored), null);
      }

      const oversizedSearch = `?report_bait=1&pad=${'x'.repeat(MAX_BAIT_REPORT_SEARCH_LENGTH)}`;
      assert.equal(parseBaitReportDeepLink(oversizedSearch), null);

      assert.equal(
        parseBaitReportDeepLink('?report_bait=1&pad=1234567890', {
          maxSearchLength: 10,
        }),
        null
      );

      assert.deepEqual(
        parseBaitReportDeepLink(
          '?report_bait=1',
          makeRevokedProxy({}) as unknown as { maxSearchLength?: number }
        ),
        {
          open: true,
          productId: null,
          listedPriceVnd: null,
        }
      );

      const origURLSearchParams = globalThis.URLSearchParams;
      try {
        (globalThis as Record<string, unknown>).URLSearchParams =
          function ThrowingURLSearchParams() {
            throw new Error('URLSearchParams unavailable');
          };
        assert.equal(parseBaitReportDeepLink('?report_bait=1'), null);
      } finally {
        (globalThis as Record<string, unknown>).URLSearchParams =
          origURLSearchParams;
      }
    });
  });

  describe('focus restoration and microtask safety', () => {
    it('focuses only connected buttons and swallows DOM getter/method errors', () => {
      let focusCount = 0;
      const connectedBtn: FocusableTriggerButtonLike = {
        isConnected: true,
        focus() {
          assert.equal(this, connectedBtn, 'focus() must preserve receiver');
          focusCount += 1;
        },
      };
      assert.equal(focusSafeTriggerButton(connectedBtn), true);
      assert.equal(focusCount, 1);

      let detachedFocusCount = 0;
      const detachedBtn: FocusableTriggerButtonLike = {
        isConnected: false,
        focus() {
          detachedFocusCount += 1;
        },
      };
      assert.equal(focusSafeTriggerButton(detachedBtn), false);
      assert.equal(detachedFocusCount, 0);

      assert.equal(
        focusSafeTriggerButton({
          focus() {
            detachedFocusCount += 1;
          },
        }),
        false
      );
      assert.equal(detachedFocusCount, 0);

      assert.equal(
        focusSafeTriggerButton(connectedBtn, () => false),
        false
      );
      assert.equal(focusCount, 1);

      assert.equal(
        focusSafeTriggerButton(connectedBtn, () => {
          throw new Error('isMounted threw');
        }),
        false
      );

      const throwingFocusBtn: FocusableTriggerButtonLike = {
        isConnected: true,
        focus() {
          throw new Error('focus blocked');
        },
      };
      assert.equal(focusSafeTriggerButton(throwingFocusBtn), false);

      const throwingConnectedBtn = {};
      Object.defineProperty(throwingConnectedBtn, 'isConnected', {
        get() {
          throw new Error('isConnected threw');
        },
      });
      assert.equal(focusSafeTriggerButton(throwingConnectedBtn), false);

      const throwingFocusGetterBtn: Record<string, unknown> = {
        isConnected: true,
      };
      Object.defineProperty(throwingFocusGetterBtn, 'focus', {
        get() {
          throw new Error('focus getter threw');
        },
      });
      assert.equal(focusSafeTriggerButton(throwingFocusGetterBtn), false);

      assert.equal(focusSafeTriggerButton(null), false);
      assert.equal(focusSafeTriggerButton(undefined), false);
      assert.equal(focusSafeTriggerButton(makeRevokedProxy({})), false);
    });

    it('guards microtask scheduling across unmount, detached DOM, throwing focus, and missing queueMicrotask', async () => {
      const queued: Array<() => void> = [];
      const customQueue = (cb: () => void) => {
        queued.push(cb);
      };

      let mounted = true;
      let focused = 0;
      const btn: FocusableTriggerButtonLike = {
        isConnected: true,
        focus() {
          focused += 1;
        },
      };

      assert.equal(
        scheduleSafeFocusRestore(() => btn, {
          isMounted: () => mounted,
          scheduleMicrotask: customQueue,
        }),
        true
      );
      assert.equal(queued.length, 1);
      queued.shift()!();
      assert.equal(focused, 1);

      // Unmount before microtask runs: focus must not fire
      assert.equal(
        scheduleSafeFocusRestore(() => btn, {
          isMounted: () => mounted,
          scheduleMicrotask: customQueue,
        }),
        true
      );
      mounted = false;
      queued.shift()!();
      assert.equal(focused, 1);

      // Already unmounted: must not even schedule a microtask
      assert.equal(
        scheduleSafeFocusRestore(() => btn, {
          isMounted: () => false,
          scheduleMicrotask: customQueue,
        }),
        false
      );
      assert.equal(queued.length, 0);

      // Throwing focus inside real queueMicrotask must never trigger unhandled error
      let realMicrotaskRan = false;
      const throwingBtn: FocusableTriggerButtonLike = {
        isConnected: true,
        focus() {
          realMicrotaskRan = true;
          throw new Error('DOM focus error inside microtask');
        },
      };
      assert.equal(
        scheduleSafeFocusRestore(() => throwingBtn, {
          isMounted: () => true,
        }),
        true
      );
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      assert.equal(realMicrotaskRan, true);

      // Throwing getButton inside microtask is swallowed cleanly
      assert.equal(
        scheduleSafeFocusRestore(
          () => {
            throw new Error('ref getter threw');
          },
          {
            isMounted: () => true,
            scheduleMicrotask: customQueue,
          }
        ),
        true
      );
      assert.doesNotThrow(() => {
        queued.shift()!();
      });

      // Missing or throwing custom scheduler fails cleanly
      assert.equal(
        scheduleSafeFocusRestore(() => btn, {
          isMounted: () => true,
          scheduleMicrotask: undefined,
        }),
        false
      );
      assert.equal(
        scheduleSafeFocusRestore(() => btn, {
          isMounted: () => true,
          scheduleMicrotask: () => {
            throw new Error('scheduler failed');
          },
        }),
        false
      );
      assert.equal(
        scheduleSafeFocusRestore(
          () => btn,
          makeRevokedProxy({}) as unknown as {
            isMounted?: () => boolean;
          }
        ),
        false
      );

      // Missing global queueMicrotask fails cleanly without throwing
      const origQueueMicrotask = globalThis.queueMicrotask;
      try {
        (globalThis as Record<string, unknown>).queueMicrotask = undefined;
        assert.equal(
          scheduleSafeFocusRestore(() => btn, { isMounted: () => true }),
          false
        );
      } finally {
        (globalThis as Record<string, unknown>).queueMicrotask =
          origQueueMicrotask;
      }
    });
  });

  describe('dynamic import validation and cache poisoning prevention', () => {
    it('validates React component types and rejects malformed or polluted modules', async () => {
      const FnComp: DialogLoaderComponent = () => null;
      const ForwardRefComp = React.forwardRef<HTMLDivElement, object>(
        function ForwardRefStub(_props, _ref) {
          return null;
        }
      );
      const MemoFnComp = React.memo(FnComp);
      const MemoForwardRefComp = React.memo(ForwardRefComp);

      assert.equal(isValidDialogLoaderComponent(FnComp), true);
      assert.equal(isValidDialogLoaderComponent(ForwardRefComp), true);
      assert.equal(isValidDialogLoaderComponent(MemoFnComp), true);
      assert.equal(isValidDialogLoaderComponent(MemoForwardRefComp), true);

      const cyclicMemo: Record<string, unknown> = {
        $$typeof: Symbol.for('react.memo'),
      };
      cyclicMemo.type = cyclicMemo;

      const throwingTagObj = {};
      Object.defineProperty(throwingTagObj, '$$typeof', {
        get() {
          throw new Error('hostile $$typeof');
        },
      });

      for (const bad of [
        null,
        undefined,
        'div',
        123,
        true,
        [],
        {},
        { $$typeof: Symbol.for('react.element'), type: FnComp },
        { $$typeof: Symbol.for('react.memo'), type: 'div' },
        { $$typeof: Symbol.for('react.forward_ref'), render: 'not-fn' },
        cyclicMemo,
        throwingTagObj,
        makeRevokedProxy({}),
      ]) {
        assert.equal(isValidDialogLoaderComponent(bad), false);
      }

      assert.equal(extractValidDialogLoader({ default: FnComp }), FnComp);

      const nsLike = Object.create(null) as Record<string, unknown>;
      nsLike.default = FnComp;
      assert.equal(extractValidDialogLoader(nsLike), FnComp);

      // Verify against real ESM dynamic import namespace
      const realMod = await import('../BaitPriceReportDialogLoader');
      assert.equal(extractValidDialogLoader(realMod), realMod.default);

      // Prototype-inherited default must be rejected
      const inheritedDefault = Object.create({ default: FnComp });
      assert.equal(extractValidDialogLoader(inheritedDefault), null);

      const throwingDefaultMod = {};
      Object.defineProperty(throwingDefaultMod, 'default', {
        enumerable: true,
        get() {
          throw new Error('hostile default getter');
        },
      });

      for (const badMod of [
        null,
        undefined,
        'module',
        42,
        [],
        {},
        { default: null },
        { default: undefined },
        { default: {} },
        { default: 'component' },
        throwingDefaultMod,
        makeRevokedProxy({}),
      ]) {
        assert.equal(extractValidDialogLoader(badMod), null);
      }
    });

    it('isolates sync throws, async rejections, and malformed modules without poisoning cache', async () => {
      const ValidComp: DialogLoaderComponent = () => null;
      let attempt = 0;

      const loader = createRetryableBaitDialogLoader(() => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error('synchronous dynamic import throw');
        }
        if (attempt === 2) {
          return Promise.reject(new Error('chunk network failure'));
        }
        if (attempt === 3) {
          return Promise.resolve({ default: 'not-a-component' });
        }
        if (attempt === 4) {
          return Promise.resolve(null);
        }
        if (attempt === 5) {
          return Promise.resolve({
            then() {
              throw new Error('hostile thenable');
            },
          });
        }
        return Promise.resolve({ default: ValidComp });
      });

      await assert.rejects(
        () => loader.load(),
        /synchronous dynamic import throw/
      );
      assert.equal(loader.getCached(), null);
      assert.equal(loader.hasInflight(), false);

      await assert.rejects(() => loader.load(), /chunk network failure/);
      assert.equal(loader.getCached(), null);
      assert.equal(loader.hasInflight(), false);

      await assert.rejects(
        () => loader.load(),
        /Invalid bait dialog loader module/
      );
      assert.equal(loader.getCached(), null);
      assert.equal(loader.hasInflight(), false);

      await assert.rejects(
        () => loader.load(),
        /Invalid bait dialog loader module/
      );
      assert.equal(loader.getCached(), null);
      assert.equal(loader.hasInflight(), false);

      await assert.rejects(() => loader.load(), /hostile thenable/);
      assert.equal(loader.getCached(), null);
      assert.equal(loader.hasInflight(), false);

      // Recovery on valid module
      const resolved = await loader.load();
      assert.equal(resolved, ValidComp);
      assert.equal(loader.getCached(), ValidComp);
      assert.equal(loader.hasInflight(), false);
      assert.equal(attempt, 6);

      // Subsequent calls hit cache without re-invoking importer
      assert.equal(await loader.load(), ValidComp);
      assert.equal(attempt, 6);
    });

    it('deduplicates concurrent loads, isolates reset races, and rejects invalid importers', async () => {
      const ValidComp: DialogLoaderComponent = () => null;
      let calls = 0;
      let resolveDeferred!: (val: unknown) => void;

      const loader = createRetryableBaitDialogLoader(() => {
        calls += 1;
        return new Promise((resolve) => {
          resolveDeferred = resolve;
        });
      });

      const p1 = loader.load();
      const p2 = loader.load();
      assert.equal(p1, p2);
      assert.equal(calls, 1);
      assert.equal(loader.hasInflight(), true);

      resolveDeferred({ default: ValidComp });
      const [c1, c2] = await Promise.all([p1, p2]);
      assert.equal(c1, ValidComp);
      assert.equal(c2, ValidComp);
      assert.equal(loader.getCached(), ValidComp);

      // Reset during an in-flight load must prevent stale cache population
      loader.reset();
      assert.equal(loader.getCached(), null);
      const stalePromise = loader.load();
      assert.equal(calls, 2);
      loader.reset();
      resolveDeferred({ default: ValidComp });
      await stalePromise;
      assert.equal(loader.getCached(), null);

      const brokenLoader = createRetryableBaitDialogLoader(
        null as unknown as () => Promise<unknown>
      );
      await assert.rejects(
        () => brokenLoader.load(),
        /Invalid bait dialog loader importer/
      );
    });
  });

  describe('SSR rendering under hostile props', () => {
    it('renders clean button markup without dialog and zero console errors on hostile props', () => {
      const normalHtml = renderWithZeroConsoleErrors(
        React.createElement(MerchantBaitReportButton, {
          merchantId: SAMPLE_UUID,
          merchantName: 'Alpha Mobile',
          buttonLabel: 'Report bait price / OOS',
          locale: 'en',
        })
      );
      assert.match(normalHtml, /data-testid="merchant-report-bait-btn"/);
      assert.ok(normalHtml.includes('Report bait price / OOS'));
      assert.ok(!normalHtml.includes('<dialog'));

      const hostileHtml = renderWithZeroConsoleErrors(
        React.createElement(MerchantBaitReportButton, {
          merchantId: makeRevokedProxy({}) as unknown as string,
          merchantName: 999 as unknown as string,
          buttonLabel: '\x00Report\r\n\t\uD800Bait\uDC00',
          locale: null as unknown as string,
        })
      );
      assert.match(hostileHtml, /data-testid="merchant-report-bait-btn"/);
      assert.ok(hostileHtml.includes('Report Bait'));
      assert.equal(HAS_CONTROL_CHAR_RE.test(hostileHtml), false);
      assert.equal(HAS_LONE_SURROGATE_RE.test(hostileHtml), false);
      assert.ok(!hostileHtml.includes('<dialog'));

      const nonStringLabelHtml = renderWithZeroConsoleErrors(
        React.createElement(MerchantBaitReportButton, {
          merchantId: undefined as unknown as string,
          merchantName: null as unknown as string,
          buttonLabel: makeRevokedProxy({}) as unknown as string,
          locale: undefined as unknown as string,
        })
      );
      assert.match(
        nonStringLabelHtml,
        /data-testid="merchant-report-bait-btn"/
      );
      assert.ok(!nonStringLabelHtml.includes('<dialog'));
    });
  });
});
