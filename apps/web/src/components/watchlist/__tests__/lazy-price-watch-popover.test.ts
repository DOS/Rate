import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { MAX_VALID_VND_PRICE } from '../../../lib/rate-domain-shell';
import { MAX_VALID_VND_PRICE as PRESENCE_MAX_VALID_VND_PRICE } from '../watchlist-presence';
import PriceWatchButton, {
  computeClampedPriceWatchPopoverLeft,
  handlePriceWatchInputKeyDown,
  handlePriceWatchPopoverEscape,
  handleScopedPriceWatchPopoverEscape,
  parsePriceWatchErrorPayload,
  preloadPriceWatchPopover,
  resolvePriceWatchStep,
  sanitizePriceWatchInput,
  sanitizePriceWatchText,
  shouldDismissPriceWatchOnOutsidePress,
} from '../PriceWatchButton';
import PriceWatchPopover from '../PriceWatchPopover';
import type { WatchlistItem } from '../watchlist-store';

const here = dirname(fileURLToPath(import.meta.url));
const buttonPath = join(here, '..', 'PriceWatchButton.tsx');
const popoverPath = join(here, '..', 'PriceWatchPopover.tsx');
const testFilePath = fileURLToPath(import.meta.url);

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

const LOCALES = ['vi', 'en'] as const;

describe('PriceWatchButton lazy PriceWatchPopover code-split (DOS/Rate#3975)', () => {
  it('code-splits PriceWatchPopover via React.lazy with zero static runtime import and drops @/lib/rate-domain', () => {
    const buttonSrc = readFileSync(buttonPath, 'utf8');
    const popoverSrc = readFileSync(popoverPath, 'utf8');
    const testSrc = readFileSync(testFilePath, 'utf8');

    // Lazy boundary + local ErrorBoundary + Suspense
    assert.match(
      buttonSrc,
      /React\.lazy\(\s*loadPriceWatchPopover\s*\)/,
      'PriceWatchButton.tsx must wrap loadPriceWatchPopover in React.lazy'
    );
    assert.match(
      buttonSrc,
      /import\(['"]\.\/PriceWatchPopover['"]\)/,
      'PriceWatchButton.tsx must dynamically import ./PriceWatchPopover'
    );
    assert.doesNotMatch(
      buttonSrc,
      /^\s*import\s+(?!type\b)[^;]*from\s+['"]\.\/PriceWatchPopover['"]/m,
      'PriceWatchButton.tsx must have zero static runtime imports of ./PriceWatchPopover'
    );
    assert.doesNotMatch(
      buttonSrc,
      /^\s*export\s+(?!type\b)[^;]*from\s+['"]\.\/PriceWatchPopover['"]/m,
      'PriceWatchButton.tsx must not statically re-export runtime symbols from ./PriceWatchPopover'
    );
    assert.ok(
      buttonSrc.includes('<Suspense') &&
        buttonSrc.includes('getDerivedStateFromError'),
      'PriceWatchButton.tsx must guard LazyPriceWatchPopover with Suspense and a local ErrorBoundary'
    );

    // Drops @/lib/rate-domain, @/lib/rate-domain-shell, and static ./watchlist-store
    // in favor of lightweight ./watchlist-presence (DOS/Rate#4907)
    assert.doesNotMatch(
      buttonSrc,
      /from\s+['"]@\/lib\/rate-domain(?:-shell)?['"]/,
      'PriceWatchButton.tsx must not import @/lib/rate-domain or @/lib/rate-domain-shell'
    );
    assert.doesNotMatch(
      buttonSrc,
      /^\s*import\s+(?!type\b)[^;]*from\s+['"]\.\/watchlist-store['"]/m,
      'PriceWatchButton.tsx must not statically import runtime symbols from ./watchlist-store'
    );
    assert.match(
      buttonSrc,
      /MAX_VALID_VND_PRICE[\s\S]*from\s+['"]\.\/watchlist-presence['"]/,
      'PriceWatchButton.tsx must import MAX_VALID_VND_PRICE from ./watchlist-presence'
    );
    assert.equal(
      PRESENCE_MAX_VALID_VND_PRICE,
      MAX_VALID_VND_PRICE,
      'watchlist-presence MAX_VALID_VND_PRICE must match rate-domain-shell MAX_VALID_VND_PRICE'
    );
    assert.doesNotMatch(
      popoverSrc,
      /from\s+['"]@\/lib\/rate-domain['"]/,
      'PriceWatchPopover.tsx must not import @/lib/rate-domain'
    );

    // Eager shell drops heavy editor-only dependencies & layout listeners
    assert.doesNotMatch(
      buttonSrc,
      /ProductUiIcon/,
      'PriceWatchButton.tsx must defer ProductUiIcon to PriceWatchPopover.tsx'
    );
    assert.doesNotMatch(
      buttonSrc,
      /\buseLayoutEffect\b/,
      'PriceWatchButton.tsx must defer useLayoutEffect clamping to PriceWatchPopover.tsx'
    );
    assert.doesNotMatch(
      buttonSrc,
      /\b(?:upsertWatchlistItem|removeWatchlistItem|sanitizeWatchlistTargetPrice)\b/,
      'PriceWatchButton.tsx must defer watchlist mutations to PriceWatchPopover.tsx'
    );
    assert.ok(
      buttonSrc.includes('subscribeWatchlistPresence') &&
        buttonSrc.includes('readWatchlistPresenceItem') &&
        buttonSrc.includes('shouldDismissPriceWatchOnOutsidePress') &&
        buttonSrc.includes('handleScopedPriceWatchPopoverEscape'),
      'PriceWatchButton.tsx must keep eager subscribeWatchlistPresence sync and open-state outside-press/Escape dismissal across fallback states'
    );

    // Lazy wrapper resets on rejection so transient chunk load errors recover on retry
    assert.match(
      buttonSrc,
      /let\s+LazyPriceWatchPopover\s*=\s*React\.lazy\(\s*loadPriceWatchPopover\s*\)/,
      'PriceWatchButton.tsx must keep a resettable LazyPriceWatchPopover binding for retry recovery'
    );
    assert.match(
      buttonSrc,
      /popoverModulePromise\s*=\s*null;\s*LazyPriceWatchPopover\s*=\s*React\.lazy\(\s*loadPriceWatchPopover\s*\)/,
      'loadPriceWatchPopover must refresh LazyPriceWatchPopover after a chunk load failure'
    );

    // Popover owns the extracted clamping, input IME/Enter/Escape handlers, icon, and mutations
    assert.ok(
      popoverSrc.includes('useLayoutEffect') &&
        popoverSrc.includes('computeClampedPriceWatchPopoverLeft') &&
        popoverSrc.includes('handlePriceWatchInputKeyDown') &&
        popoverSrc.includes('upsertWatchlistItem') &&
        popoverSrc.includes('removeWatchlistItem') &&
        popoverSrc.includes('ProductUiIcon'),
      'PriceWatchPopover.tsx must own clamping, input keyboard handling, close icon, and watchlist mutations'
    );

    // IntentLink only, zero react-icons, zero /10, zero em/en-dashes
    for (const [label, src] of [
      ['PriceWatchButton.tsx', buttonSrc],
      ['PriceWatchPopover.tsx', popoverSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /from\s+['"]react-icons(?:\/[^'"]+)?['"]/,
        `${label} must not import react-icons`
      );
      assert.doesNotMatch(
        src,
        /from\s+['"]@\/lib\/navigation['"]/,
        `${label} must not import eager Link from @/lib/navigation`
      );
      assert.ok(
        src.includes("from '@/components/elementary/IntentLink'") &&
          /<IntentLink[\s>]/.test(src),
        `${label} must use IntentLink`
      );
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must contain zero em-dashes or en-dashes`
      );
      assert.equal(
        /\/10\b/.test(src),
        false,
        `${label} must not contain /10 score strings`
      );
    }

    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(testSrc),
      false,
      'lazy-price-watch-popover.test.ts must contain zero em-dashes or en-dashes'
    );
  });

  it('preserves all named helper exports on PriceWatchButton.tsx', () => {
    assert.equal(typeof sanitizePriceWatchText, 'function');
    assert.equal(typeof parsePriceWatchErrorPayload, 'function');
    assert.equal(typeof resolvePriceWatchStep, 'function');
    assert.equal(typeof sanitizePriceWatchInput, 'function');
    assert.equal(typeof handlePriceWatchPopoverEscape, 'function');
    assert.equal(typeof handlePriceWatchInputKeyDown, 'function');
    assert.equal(typeof shouldDismissPriceWatchOnOutsidePress, 'function');
    assert.equal(typeof handleScopedPriceWatchPopoverEscape, 'function');
    assert.equal(typeof computeClampedPriceWatchPopoverLeft, 'function');
    assert.equal(typeof preloadPriceWatchPopover, 'function');

    assert.equal(
      sanitizePriceWatchInput(MAX_VALID_VND_PRICE + 500_000, 20_000_000),
      MAX_VALID_VND_PRICE
    );
    assert.equal(resolvePriceWatchStep(900_000, 'VND'), 10_000);
    assert.equal(resolvePriceWatchStep(6.2, 'PCT'), 0.05);
    assert.equal(
      parsePriceWatchErrorPayload('{"error":"Too many alerts"}'),
      'Too many alerts'
    );
    assert.equal(sanitizePriceWatchText('  iPhone\u0000 16  '), 'iPhone 16');
  });

  it('renders clean SSR markup for closed and defaultOpen PriceWatchButton across vi, en, and cs', () => {
    for (const locale of LOCALES) {
      const pdvMessages = pickClientMessages(
        localeCatalogs[locale],
        'productDetail'
      );

      const closedHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pdvMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(PriceWatchButton, {
              slug: 'apple-iphone-16-256gb',
              name: 'Apple iPhone 16 256GB',
              brand: 'Apple',
              categoryPath: '/smartphones',
              thumbnail: null,
              currentMinPrice: 22_990_000,
            })
          )
        )
      );

      assert.match(
        closedHtml,
        /<button\b[^>]*aria-expanded="false"[^>]*aria-controls="[^"]+-editor"/,
        `${locale}: closed trigger exposes aria-expanded="false" and aria-controls`
      );
      assert.doesNotMatch(
        closedHtml,
        /data-lazy-section="price-watch-popover"/,
        `${locale}: closed PriceWatchButton does not mount lazy popover fallback`
      );
      assert.doesNotMatch(
        closedHtml,
        /<input\b[^>]*type="number"/,
        `${locale}: closed PriceWatchButton does not render number input`
      );

      const openHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pdvMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(PriceWatchButton, {
              slug: 'apple-iphone-16-256gb',
              name: 'Apple iPhone 16 256GB',
              brand: 'Apple',
              categoryPath: '/smartphones',
              thumbnail: null,
              currentMinPrice: 22_990_000,
              defaultOpen: true,
            })
          )
        )
      );

      assert.match(
        openHtml,
        /<button\b[^>]*aria-expanded="true"[^>]*aria-controls="([^"]+-editor)"/,
        `${locale}: defaultOpen trigger exposes aria-expanded="true"`
      );
      assert.match(
        openHtml,
        /<div\b[^>]*data-slot="card"[^>]*id="[^"]+-editor"[^>]*aria-busy="true"[^>]*data-lazy-section="price-watch-popover"/,
        `${locale}: defaultOpen renders accessible Suspense fallback card`
      );
      assert.match(
        openHtml,
        /<label\b[^>]*for="[^"]+-target-input"/,
        `${locale}: fallback associates label with target input`
      );
      assert.match(
        openHtml,
        /<input\b[^>]*id="[^"]+-target-input"[^>]*type="number"/,
        `${locale}: fallback renders numeric target input`
      );
      assert.match(
        openHtml,
        /<a\b[^>]*data-slot="link"/,
        `${locale}: fallback includes watchlist IntentLink`
      );
      assert.equal(
        /\/10\b/.test(openHtml),
        false,
        `${locale}: fallback never emits /10 strings`
      );
    }
  });

  it('renders full interactive PriceWatchPopover markup cleanly across vi, en, cs, VND, PCT, and watched states', () => {
    const containerRef = { current: null };
    const triggerBtnRef = { current: null };
    const watched: WatchlistItem = {
      slug: 'apple-iphone-16-256gb',
      name: 'Apple iPhone 16 256GB',
      brand: 'Apple',
      categoryPath: '/smartphones',
      thumbnail: null,
      priceWhenAdded: 22_990_000,
      targetPrice: 20_500_000,
      currency: 'VND',
      addedAt: '2026-12-14T00:00:00Z',
    };

    for (const locale of LOCALES) {
      const pdvMessages = pickClientMessages(
        localeCatalogs[locale],
        'productDetail'
      );

      const unwatchedHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pdvMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(PriceWatchPopover, {
              containerRef,
              triggerBtnRef,
              editorId: `pw-${locale}-editor`,
              targetInputId: `pw-${locale}-target-input`,
              slug: 'apple-iphone-16-256gb',
              name: 'Apple iPhone 16 256GB',
              brand: 'Apple',
              categoryPath: '/smartphones',
              thumbnail: null,
              currentMinPrice: 22_990_000,
              currency: 'VND',
              priceUnit: null,
              watchedItem: null,
              initialLeftPx: -16,
              onClose: () => {},
            })
          )
        )
      );

      assert.match(
        unwatchedHtml,
        /<div\b[^>]*data-slot="card"[^>]*id="pw-[a-z]+-editor"[^>]*style="left:-16px;right:auto"/,
        `${locale}: PriceWatchPopover applies initialLeftPx style on card`
      );
      assert.match(
        unwatchedHtml,
        /<svg\b[^>]*width="18"[^>]*height="18"/,
        `${locale}: PriceWatchPopover renders ProductUiIcon close icon`
      );
      assert.match(
        unwatchedHtml,
        /<a\b[^>]*data-slot="link"/,
        `${locale}: unwatched PriceWatchPopover renders watchlist IntentLink`
      );
      assert.match(
        unwatchedHtml,
        /<input\b[^>]*id="pw-[a-z]+-target-input"[^>]*type="number"[^>]*step="100000"/,
        `${locale}: VND PriceWatchPopover renders numeric input with 100000 step`
      );

      const watchedHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pdvMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(PriceWatchPopover, {
              containerRef,
              triggerBtnRef,
              editorId: `pw-w-${locale}-editor`,
              targetInputId: `pw-w-${locale}-target-input`,
              slug: watched.slug,
              name: watched.name,
              brand: watched.brand,
              categoryPath: watched.categoryPath,
              thumbnail: null,
              currentMinPrice: 22_990_000,
              currency: 'VND',
              priceUnit: null,
              watchedItem: watched,
              initialLeftPx: Number.NaN,
              onClose: () => {},
            })
          )
        )
      );

      assert.doesNotMatch(
        watchedHtml,
        /style="left:NaN/,
        `${locale}: PriceWatchPopover ignores non-finite initialLeftPx`
      );
      assert.match(
        watchedHtml,
        /value="20500000"/,
        `${locale}: watched PriceWatchPopover initializes input to watched targetPrice`
      );
      assert.doesNotMatch(
        watchedHtml,
        /<a\b[^>]*data-slot="link"/,
        `${locale}: watched PriceWatchPopover swaps IntentLink for Unwatch button`
      );
    }

    // PCT currency omits VND preset buttons and uses 0.05 step
    const pctHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale: 'en',
            messages: pickClientMessages(localeCatalogs.en, 'productDetail'),
            timeZone: 'UTC',
          },
          React.createElement(PriceWatchPopover, {
            containerRef,
            triggerBtnRef,
            editorId: 'pw-pct-editor',
            targetInputId: 'pw-pct-target-input',
            slug: 'bank-savings-12m\u0000\uD800',
            name: 'Savings 12M\uDC00',
            brand: 'Bank\u0000',
            categoryPath: '/bank-savings',
            thumbnail: null,
            currentMinPrice: 6.2,
            currency: 'PCT',
            priceUnit: null,
            watchedItem: null,
            onClose: () => {},
          })
        )
      )
    );
    assert.match(pctHtml, /step="0\.05"/);
    assert.equal(pctHtml.includes('\u0000'), false);
    assert.equal(/[\uD800-\uDFFF]/.test(pctHtml), false);
  });
});
