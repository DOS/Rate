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
import ShoppingIntentPanel, {
  dispatchShoppingIntentRetryAction,
  isRetryableIntentError,
  resolveNextRetryActionForError,
  type IntentErrorKind,
  type ShoppingIntentRetryAction,
} from '../ShoppingIntentPanel';

const here = dirname(fileURLToPath(import.meta.url));
const panelPath = join(here, '..', 'ShoppingIntentPanel.tsx');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-shopping-intent-error-retry',
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

function renderPanel(
  locale: 'vi' | 'en',
  props: React.ComponentProps<typeof ShoppingIntentPanel>
): string {
  const messages = pickClientMessages(localeCatalogs[locale], 'watchlist');
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        { locale, timeZone: 'Asia/Ho_Chi_Minh', messages },
        React.createElement(ShoppingIntentPanel, { locale, ...props })
      )
    )
  );
}

describe('shopping-intent inline error retry helpers', () => {
  const actions: readonly ShoppingIntentRetryAction[] = [
    'parse_and_match',
    'match_criteria',
    'check_all',
  ];

  it('allows retry only on generic or rate_limit errors with a valid action', () => {
    for (const action of actions) {
      assert.equal(isRetryableIntentError('generic', action), true);
      assert.equal(isRetryableIntentError('rate_limit', action), true);
      assert.equal(isRetryableIntentError('invalid', action), false);
      assert.equal(isRetryableIntentError('none', action), false);

      assert.equal(resolveNextRetryActionForError('generic', action), action);
      assert.equal(
        resolveNextRetryActionForError('rate_limit', action),
        action
      );
      assert.equal(resolveNextRetryActionForError('invalid', action), null);
      assert.equal(resolveNextRetryActionForError('none', action), null);
    }

    assert.equal(isRetryableIntentError('generic', null), false);
    assert.equal(isRetryableIntentError('rate_limit', undefined), false);

    const adversarialActions = ['__proto__', 'constructor', 'unknown', ''];
    for (const bad of adversarialActions) {
      assert.equal(
        isRetryableIntentError('generic', bad as ShoppingIntentRetryAction),
        false
      );
      assert.equal(
        resolveNextRetryActionForError(
          'rate_limit',
          bad as ShoppingIntentRetryAction
        ),
        null
      );
    }
  });

  it('dispatches the matching handler exactly once when retryable and idle', () => {
    const cases: readonly {
      readonly action: ShoppingIntentRetryAction;
      readonly errorKind: IntentErrorKind;
      readonly expected: ShoppingIntentRetryAction;
    }[] = [
      {
        action: 'parse_and_match',
        errorKind: 'generic',
        expected: 'parse_and_match',
      },
      {
        action: 'match_criteria',
        errorKind: 'rate_limit',
        expected: 'match_criteria',
      },
      {
        action: 'check_all',
        errorKind: 'generic',
        expected: 'check_all',
      },
      {
        action: 'check_all',
        errorKind: 'rate_limit',
        expected: 'check_all',
      },
    ];

    for (const item of cases) {
      const calls: string[] = [];
      const dispatched = dispatchShoppingIntentRetryAction({
        errorKind: item.errorKind,
        lastFailedAction: item.action,
        isBusy: false,
        handlers: {
          onParseAndMatch: () => calls.push('parse_and_match'),
          onMatchCriteria: () => calls.push('match_criteria'),
          onCheckAll: () => calls.push('check_all'),
        },
      });
      assert.equal(dispatched, true);
      assert.deepEqual(calls, [item.expected]);
    }
  });

  it('blocks dispatch when busy, non-retryable, or missing an action', () => {
    const blockedCases: readonly {
      readonly errorKind: IntentErrorKind;
      readonly lastFailedAction: ShoppingIntentRetryAction | null | undefined;
      readonly isBusy: boolean;
    }[] = [
      {
        errorKind: 'generic',
        lastFailedAction: 'parse_and_match',
        isBusy: true,
      },
      {
        errorKind: 'rate_limit',
        lastFailedAction: 'check_all',
        isBusy: true,
      },
      {
        errorKind: 'invalid',
        lastFailedAction: 'parse_and_match',
        isBusy: false,
      },
      {
        errorKind: 'none',
        lastFailedAction: 'match_criteria',
        isBusy: false,
      },
      {
        errorKind: 'generic',
        lastFailedAction: null,
        isBusy: false,
      },
      {
        errorKind: 'rate_limit',
        lastFailedAction: undefined,
        isBusy: false,
      },
      {
        errorKind: 'generic',
        lastFailedAction: '__proto__' as ShoppingIntentRetryAction,
        isBusy: false,
      },
    ];

    for (const item of blockedCases) {
      let callCount = 0;
      const dispatched = dispatchShoppingIntentRetryAction({
        errorKind: item.errorKind,
        lastFailedAction: item.lastFailedAction,
        isBusy: item.isBusy,
        handlers: {
          onParseAndMatch: () => {
            callCount += 1;
          },
          onMatchCriteria: () => {
            callCount += 1;
          },
          onCheckAll: () => {
            callCount += 1;
          },
        },
      });
      assert.equal(dispatched, false);
      assert.equal(callCount, 0);
    }
  });
});

describe('shopping-intent inline error retry SSR rendering', () => {
  it('renders localized inline Retry button on generic and rate_limit errors with recorded action', () => {
    const viHtml = renderPanel('vi', {
      initialErrorKind: 'generic',
      initialLastFailedAction: 'parse_and_match',
    });
    assert.match(viHtml, /data-testid="shopping-intent-error"/);
    assert.match(viHtml, /data-testid="shopping-intent-error-retry-btn"/);
    assert.match(viHtml, /type="button"/);
    assert.match(viHtml, /min-h-11/);
    assert.match(viHtml, /sm:min-h-9/);
    assert.match(viHtml, /aria-disabled="false"/);
    assert.ok(viHtml.includes(viMessages.watchlist.intentDrawerRetryBtn));

    const enHtml = renderPanel('en', {
      initialErrorKind: 'rate_limit',
      initialLastFailedAction: 'match_criteria',
    });
    assert.match(enHtml, /data-testid="shopping-intent-error"/);
    assert.match(enHtml, /data-testid="shopping-intent-error-retry-btn"/);
    assert.ok(enHtml.includes(enMessages.watchlist.intentErrorRateLimit));
    assert.ok(enHtml.includes(enMessages.watchlist.intentDrawerRetryBtn));
  });

  it('marks the Retry button aria-disabled while batch check is in flight', () => {
    const html = renderPanel('en', {
      initialErrorKind: 'generic',
      initialLastFailedAction: 'check_all',
      initialIsBatchChecking: true,
    });
    assert.match(html, /data-testid="shopping-intent-error-retry-btn"/);
    assert.match(html, /aria-disabled="true"/);
  });

  it('hides the Retry button on invalid errors, missing action, or none state', () => {
    const invalidHtml = renderPanel('en', {
      initialErrorKind: 'invalid',
      initialLastFailedAction: 'parse_and_match',
    });
    assert.match(invalidHtml, /data-testid="shopping-intent-error"/);
    assert.doesNotMatch(
      invalidHtml,
      /data-testid="shopping-intent-error-retry-btn"/
    );

    const noActionHtml = renderPanel('vi', {
      initialErrorKind: 'generic',
      initialLastFailedAction: null,
    });
    assert.match(noActionHtml, /data-testid="shopping-intent-error"/);
    assert.doesNotMatch(
      noActionHtml,
      /data-testid="shopping-intent-error-retry-btn"/
    );

    const noneHtml = renderPanel('en', {
      initialErrorKind: 'none',
      initialLastFailedAction: 'parse_and_match',
    });
    assert.doesNotMatch(noneHtml, /data-testid="shopping-intent-error"/);
    assert.doesNotMatch(
      noneHtml,
      /data-testid="shopping-intent-error-retry-btn"/
    );
  });
});

describe('shopping-intent error retry source contracts', () => {
  it('reuses intentDrawerRetryBtn, clears stale actions, and contains no em/en-dashes', () => {
    const source = readFileSync(panelPath, 'utf8');
    const retryBtnMatches = source.match(/t\('intentDrawerRetryBtn'\)/g) ?? [];
    assert.equal(retryBtnMatches.length >= 2, true);
    assert.match(source, /data-testid="shopping-intent-error-retry-btn"/);
    assert.match(source, /aria-disabled=\{isMatching \|\| isBatchChecking\}/);
    assert.match(source, /isMatchingRef\.current = true;/);
    assert.doesNotMatch(source, /[\u2013\u2014]/);
  });
});
