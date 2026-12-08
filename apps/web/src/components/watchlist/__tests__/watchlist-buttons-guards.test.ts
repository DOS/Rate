import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import PriceWatchButton, {
  computeClampedPriceWatchPopoverLeft,
  handlePriceWatchInputKeyDown,
  handlePriceWatchPopoverEscape,
  parsePriceWatchErrorPayload,
  resolvePriceWatchStep,
  sanitizePriceWatchInput,
  sanitizePriceWatchText,
  shouldDismissPriceWatchOnOutsidePress,
} from '../PriceWatchButton';
import WatchlistQuickToggle, {
  formatWatchlistQuickToggleAriaLabel,
  normalizeQuickWatchlistSlug,
  resolveWatchlistQuickToggleA11y,
} from '../WatchlistQuickToggle';

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const messages = enMessages as unknown as Record<string, unknown>;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

// 1. Target price parsing: -0, negative, NaN, Infinity, non-safe-integer VND, and adversarial inputs
{
  const fallback20m = 19_000_000;

  // Reject -0 and '-0'
  const negZeroNum = sanitizePriceWatchInput(-0, 20_000_000);
  assert.equal(negZeroNum, fallback20m);
  assert.equal(Object.is(negZeroNum, -0), false);

  const negZeroStr = sanitizePriceWatchInput('-0', 20_000_000);
  assert.equal(negZeroStr, fallback20m);
  assert.equal(Object.is(negZeroStr, -0), false);

  // Positive 0 remains allowed
  const posZero = sanitizePriceWatchInput(0, 20_000_000);
  assert.equal(posZero, 0);
  assert.equal(Object.is(posZero, -0), false);

  // Reject negative, NaN, Infinity, -Infinity, empty, radix, and non-safe-integer VND
  const badInputs: unknown[] = [
    -1,
    -500,
    '-100',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 2,
    1e20,
    '99999999999999999999',
    '',
    '   ',
    '0x10',
    '0b101',
    '0o77',
    '15000000\u0000',
    '15000000\uD800',
    null,
    undefined,
    true,
    false,
    Symbol('bad'),
    makeRevokedProxy({ valueOf: () => 1 }),
    {
      valueOf() {
        throw new Error('boom');
      },
    },
  ];
  for (let i = 0; i < badInputs.length; i += 1) {
    const res = sanitizePriceWatchInput(badInputs[i], 20_000_000);
    assert.equal(
      res,
      fallback20m,
      `sanitizePriceWatchInput must reject badInputs[${i}]`
    );
  }

  // Valid VND rounding and upper clamp
  assert.equal(sanitizePriceWatchInput(18_500_000.6, 20_000_000), 18_500_001);
  assert.equal(sanitizePriceWatchInput('15000000', 20_000_000), 15_000_000);
  assert.equal(
    sanitizePriceWatchInput(9_000_000_000, 20_000_000),
    1_000_000_000
  );

  // PCT currency support + -0 rejection
  assert.equal(sanitizePriceWatchInput('5.25', 6.0, 'PCT'), 5.25);
  assert.equal(sanitizePriceWatchInput(-0, 6.0, 'PCT'), 5.7);
  assert.equal(sanitizePriceWatchInput('-0', 6.0, 'PCT'), 5.7);

  // Step resolution with malformed currency or price
  assert.equal(resolvePriceWatchStep(500_000, 'VND'), 10_000);
  assert.equal(resolvePriceWatchStep(5_000_000, 'VND'), 100_000);
  assert.equal(resolvePriceWatchStep(5.5, 'PCT'), 0.05);
  assert.equal(resolvePriceWatchStep(5.5, 'PCT\u0000\uD800'), 0.05);
  assert.equal(
    resolvePriceWatchStep(Number.NaN, null as unknown as string),
    100_000
  );
  assert.equal(
    resolvePriceWatchStep(-0, makeRevokedProxy({}) as unknown as string),
    100_000
  );
}

// 2. Strip lone UTF-16 surrogates and control chars from email, slug, product title, and error text
{
  assert.equal(
    sanitizePriceWatchText('  user\u0000@rate.vn\uD800\u0007  '),
    'user@rate.vn'
  );
  assert.equal(
    sanitizePriceWatchText('iPhone 16 Pro \uD800\uDC00\uD800 \u001BMax'),
    'iPhone 16 Pro \uD800\uDC00 Max'
  );
  // Preserve valid surrogate pairs (emoji) and never split them on truncation
  assert.equal(
    sanitizePriceWatchText('Deal \uD83D\uDD25'),
    'Deal \uD83D\uDD25'
  );
  assert.equal(sanitizePriceWatchText('abc\uD83D\uDD25', 4), 'abc');
  assert.equal(sanitizePriceWatchText(null), '');
  assert.equal(sanitizePriceWatchText(123), '');

  assert.equal(
    normalizeQuickWatchlistSlug('  galaxy-s25\u0000\uD800\uDC00\uDC00  '),
    'galaxy-s25\uD800\uDC00'
  );
  assert.equal(normalizeQuickWatchlistSlug('__proto__'), '');
  assert.equal(normalizeQuickWatchlistSlug('constructor'), '');

  assert.equal(
    formatWatchlistQuickToggleAriaLabel(
      'Watch\uD800 price\u0007',
      'Galaxy\uDC00 S25\u0000'
    ),
    'Watch price: Galaxy S25'
  );
  assert.equal(
    formatWatchlistQuickToggleAriaLabel(
      null as unknown as string,
      'iPhone \uD80016'
    ),
    'iPhone 16'
  );
}

// 3. Guard JSON/response error parsing against non-JSON responses, throwing getters, and revoked proxies
{
  assert.equal(
    parsePriceWatchErrorPayload(
      '{"error":"Rate\\u0000 limit\\uD800 exceeded"}'
    ),
    'Rate limit exceeded'
  );
  assert.equal(
    parsePriceWatchErrorPayload('{"message":"Invalid\\uDC00 target price"}'),
    'Invalid target price'
  );
  assert.equal(
    parsePriceWatchErrorPayload('{"error":"Raw\u0000 control"}'),
    null
  );
  assert.equal(
    parsePriceWatchErrorPayload('<!DOCTYPE html><html><body>502</body></html>'),
    null
  );
  assert.equal(parsePriceWatchErrorPayload('{broken json'), null);
  assert.equal(parsePriceWatchErrorPayload(''), null);
  assert.equal(parsePriceWatchErrorPayload('["array-error"]'), null);
  assert.equal(parsePriceWatchErrorPayload(['array-error']), null);
  assert.equal(parsePriceWatchErrorPayload(null), null);
  assert.equal(parsePriceWatchErrorPayload(undefined), null);

  // Throwing getter on `error` falls back cleanly to `message`
  const partialThrowObj = {
    get error(): string {
      throw new Error('getter boom');
    },
    message: 'Fallback\u0000 error\uD800',
  };
  assert.equal(parsePriceWatchErrorPayload(partialThrowObj), 'Fallback error');

  // Throwing getters on both fields return null
  const allThrowObj = {
    get error(): string {
      throw new Error('err boom');
    },
    get message(): string {
      throw new Error('msg boom');
    },
  };
  assert.equal(parsePriceWatchErrorPayload(allThrowObj), null);

  // Revoked proxy returns null without throwing
  const revokedErr = makeRevokedProxy({ error: 'secret' });
  assert.equal(parsePriceWatchErrorPayload(revokedErr), null);
}

// 4. Popover/keyboard/a11y helpers guard against revoked proxies, throwing getters, and -0
{
  const revokedEvent = makeRevokedProxy({
    key: 'Escape',
    preventDefault: () => {},
  });
  const noopActions = {
    saveTarget: () => {},
    closeEditor: () => {},
    focusTrigger: () => {},
  };
  assert.equal(handlePriceWatchPopoverEscape(revokedEvent, noopActions), false);
  assert.equal(handlePriceWatchInputKeyDown(revokedEvent, noopActions), null);

  const throwingContainer = {
    contains: () => {
      throw new Error('detached');
    },
  };
  assert.equal(
    shouldDismissPriceWatchOnOutsidePress(throwingContainer, {
      target: {} as EventTarget,
    }),
    false
  );
  assert.equal(
    shouldDismissPriceWatchOnOutsidePress(throwingContainer, {
      composedPath: () => {
        throw new Error('composedPath boom');
      },
    }),
    false
  );

  // Popover left clamping never emits -0 and guards revoked proxy / invalid numbers
  const revokedParams = makeRevokedProxy({
    containerLeft: 0,
    containerRight: 100,
    popoverWidth: 300,
    viewportWidth: 360,
  });
  assert.equal(computeClampedPriceWatchPopoverLeft(revokedParams), 0);
  const clampedZero = computeClampedPriceWatchPopoverLeft({
    containerLeft: 8,
    containerRight: 8,
    popoverWidth: 300,
    viewportWidth: 360,
    edgeGap: 8,
  });
  assert.equal(clampedZero, 0);
  assert.equal(Object.is(clampedZero, -0), false);
  assert.equal(
    computeClampedPriceWatchPopoverLeft({
      containerLeft: 0,
      containerRight: 100,
      popoverWidth: -10,
      viewportWidth: 360,
    }),
    0
  );

  // resolveWatchlistQuickToggleA11y guards revoked options & throwing translator
  const revokedOpts = makeRevokedProxy({
    compact: true,
    watched: true,
    itemName: 'Test',
  });
  const a11yFromRevoked = resolveWatchlistQuickToggleA11y(() => {
    throw new Error('t boom');
  }, revokedOpts);
  assert.deepEqual(a11yFromRevoked, {
    visibleLabel: '',
    ariaLabel: '',
    ariaPressed: false,
  });
}

// 5. SSR render guards for PriceWatchButton and WatchlistQuickToggle with adversarial props
{
  const buttonHtml = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale: 'en', messages, timeZone: 'UTC' },
      React.createElement(PriceWatchButton, {
        slug: 'iphone-16\u0000\uD800',
        name: 'iPhone 16\uDC00\u0007',
        brand: 'Apple\u0000',
        categoryPath: '/smartphones\u0000',
        thumbnail: null,
        currentMinPrice: -0,
        defaultOpen: true,
      })
    )
  );
  assert.ok(buttonHtml.includes('aria-expanded="true"'));
  assert.equal(buttonHtml.includes('\u0000'), false);

  const throwingItem = {
    get slug(): string {
      throw new Error('slug boom');
    },
    get name(): string {
      throw new Error('name boom');
    },
    get brand(): string {
      throw new Error('brand boom');
    },
    thumbnail: null,
    min_price: Number.NaN,
  };

  for (const compact of [false, true]) {
    const htmlFromThrowing = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'en', messages, timeZone: 'UTC' },
        React.createElement(WatchlistQuickToggle, {
          item: throwingItem,
          compact,
        })
      )
    );
    assert.ok(htmlFromThrowing.includes('aria-pressed="false"'));

    const htmlFromRevoked = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'en', messages, timeZone: 'UTC' },
        React.createElement(WatchlistQuickToggle, {
          item: makeRevokedProxy({
            slug: 's',
            name: 'n',
            brand: 'b',
            thumbnail: null,
            min_price: 100_000,
          }),
          compact,
        })
      )
    );
    assert.ok(htmlFromRevoked.includes('aria-pressed="false"'));
  }
}

console.log('watchlist-buttons-guards.test.ts passed');
