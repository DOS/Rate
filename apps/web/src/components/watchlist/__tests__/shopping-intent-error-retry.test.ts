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
  resolveMatchCriteriaRetryTarget,
  resolveNextRetryActionForError,
  type IntentErrorKind,
  type ShoppingIntentRetryAction,
} from '../ShoppingIntentPanel';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
} from '@/lib/shopping-intent-types';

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

const sampleCriteria: ShoppingIntentCriteria = {
  categorySlug: 'laptops',
  minPriceVnd: null,
  maxPriceVnd: 25_000_000,
  minRamGb: 32,
  minStorageGb: 512,
  brands: ['ASUS'],
  trustedMerchantsOnly: true,
  genuineDealsOnly: true,
  minStars5: 4.5,
  keywords: ['oled'],
};

function makeSavedIntent(
  overrides: Partial<SavedShoppingIntent> = {}
): SavedShoppingIntent {
  return {
    id: 'saved-1',
    query: 'laptop oled 32gb',
    criteria: sampleCriteria,
    createdAt: '2026-12-10T08:00:00.000Z',
    updatedAt: '2026-12-15T08:00:00.000Z',
    syncState: 'local_only',
    alertsEnabled: true,
    paused: false,
    lastCheckedAt: '2026-12-18T08:00:00.000Z',
    lastSeenPricesByProductId: {},
    ...overrides,
  };
}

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

  it('re-resolves saved intents against current list on match_criteria retry', () => {
    const original = makeSavedIntent({ id: 'saved-1' });
    const updatedCriteria: ShoppingIntentCriteria = {
      ...sampleCriteria,
      maxPriceVnd: 20_000_000,
    };
    const updated = makeSavedIntent({
      id: 'saved-1',
      criteria: updatedCriteria,
    });

    const refreshed = resolveMatchCriteriaRetryTarget({
      criteria: sampleCriteria,
      fromSaved: true,
      savedIntent: original,
      currentSavedIntents: [updated],
    });
    assert.deepEqual(refreshed.criteria, updatedCriteria);
    assert.equal(refreshed.options.fromSaved, true);
    assert.equal(refreshed.options.savedIntent, updated);

    const removed = resolveMatchCriteriaRetryTarget({
      criteria: sampleCriteria,
      fromSaved: true,
      savedIntent: original,
      currentSavedIntents: [],
    });
    assert.deepEqual(removed.criteria, sampleCriteria);
    assert.equal(removed.options.fromSaved, undefined);
    assert.equal(removed.options.savedIntent, undefined);
    assert.equal(removed.options.criteriaModified, false);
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
      initialSavedIntents: [makeSavedIntent()],
    });
    assert.match(html, /data-testid="shopping-intent-error-retry-btn"/);
    assert.match(html, /aria-disabled="true"/);
    assert.match(html, /aria-disabled:cursor-not-allowed/);
    assert.match(html, /aria-disabled:opacity-50/);
  });

  it('hides check_all Retry button when no active saved intents remain', () => {
    const emptyHtml = renderPanel('en', {
      initialErrorKind: 'generic',
      initialLastFailedAction: 'check_all',
      initialSavedIntents: [],
    });
    assert.match(emptyHtml, /data-testid="shopping-intent-error"/);
    assert.doesNotMatch(
      emptyHtml,
      /data-testid="shopping-intent-error-retry-btn"/
    );

    const allPausedHtml = renderPanel('vi', {
      initialErrorKind: 'rate_limit',
      initialLastFailedAction: 'check_all',
      initialSavedIntents: [makeSavedIntent({ paused: true })],
    });
    assert.match(allPausedHtml, /data-testid="shopping-intent-error"/);
    assert.doesNotMatch(
      allPausedHtml,
      /data-testid="shopping-intent-error-retry-btn"/
    );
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
    assert.match(
      source,
      /goalInputRef\.current\?\.focus\(\{ preventScroll: true \}\)/
    );
    const batchSuccessMatch = source.match(
      /else if \(outcome\.ok && options\?\.manual\) \{([\s\S]*?)\n {10}\}/
    );
    assert.ok(batchSuccessMatch, 'expected manual batch success branch');
    assert.doesNotMatch(batchSuccessMatch[1]!, /setLastFailedAction\(/);
    assert.doesNotMatch(batchSuccessMatch[1]!, /lastFailedRetryPayloadRef/);
    assert.doesNotMatch(source, /[\u2013\u2014]/);
  });

  it('syncs goal input query before re-running parse_and_match on retry without touching other retry branches', () => {
    const source = readFileSync(panelPath, 'utf8');
    const retryHandlerMatch = source.match(
      /const handleRetryFailedAction = \(\) => \{([\s\S]*?)\n {2}\};/
    );
    assert.ok(retryHandlerMatch, 'expected handleRetryFailedAction body');
    const retryBody = retryHandlerMatch[1]!;

    const parseBranchMatch = retryBody.match(
      /onParseAndMatch: \(\) => \{([\s\S]*?)\n {8}\},/
    );
    assert.ok(parseBranchMatch, 'expected onParseAndMatch retry handler');
    const parseBranch = parseBranchMatch[1]!;
    const setQueryIdx = parseBranch.indexOf('setQuery(payload.query);');
    const runParseIdx = parseBranch.indexOf(
      'void runParseAndMatch(payload.query, payload.handoffOverrides);'
    );
    assert.ok(
      setQueryIdx >= 0,
      'expected setQuery(payload.query) inside onParseAndMatch retry handler'
    );
    assert.ok(
      runParseIdx > setQueryIdx,
      'expected setQuery(payload.query) immediately before runParseAndMatch'
    );
    assert.match(
      parseBranch,
      /setQuery\(payload\.query\);\s+void runParseAndMatch\(payload\.query, payload\.handoffOverrides\);/
    );

    const matchBranchMatch = retryBody.match(
      /onMatchCriteria: \(\) => \{([\s\S]*?)\n {8}\},/
    );
    assert.ok(matchBranchMatch, 'expected onMatchCriteria retry handler');
    assert.doesNotMatch(matchBranchMatch[1]!, /setQuery\(/);

    const checkAllBranchMatch = retryBody.match(
      /onCheckAll: \(\) => \{([\s\S]*?)\n {8}\},/
    );
    assert.ok(checkAllBranchMatch, 'expected onCheckAll retry handler');
    assert.doesNotMatch(checkAllBranchMatch[1]!, /setQuery\(/);

    assert.match(
      retryBody,
      /if \(dispatched\) \{\s+goalInputRef\.current\?\.focus\(\{ preventScroll: true \}\);\s+\}/
    );
  });
});
