import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import {
  DEALS_SERVER_ONLY_KEYS,
  DEVELOPERS_CLIENT_KEYS,
  LEADERBOARD_SERVER_ONLY_KEYS,
  MERCHANTS_DIRECTORY_CLIENT_KEYS,
  pickClientMessages,
  pickClientMessagesDelta,
  type ClientMessageScope,
} from '../../../lib/client-messages';
import ClientMessagesDeltaProvider, {
  mergeClientMessageDelta,
} from '../ClientMessagesDeltaProvider';

const here = dirname(fileURLToPath(import.meta.url));
const clientMessagesPath = join(here, '..', 'ClientMessages.tsx');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const CATALOGS = {
  en: enMessages as unknown as Record<string, unknown>,
  vi: viMessages as unknown as Record<string, unknown>,
} as const;

function DealsConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tStars = useTranslations('starRating');
  const tDeals = useTranslations('deals');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement('span', { 'data-probe': 'stars' }, tStars('noRating')),
    React.createElement(
      'span',
      { 'data-probe': 'deals-shared' },
      tDeals('radarBadgeGenuine', { pct: 12 })
    ),
    React.createElement(
      'span',
      { 'data-probe': 'deals-delta' },
      tDeals('couponsCopyBtn')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'deals-copy-aria' },
      tDeals('couponsCopyAria', { code: 'SAVE10', store: 'Shopee' })
    )
  );
}

function LeaderboardConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tLb = useTranslations('leaderboard');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement(
      'span',
      { 'data-probe': 'lb-hub-btn' },
      tLb('hubViewFullBtn')
    )
  );
}

function DevelopersConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tDev = useTranslations('developers');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement(
      'span',
      { 'data-probe': 'dev-pg-title' },
      tDev('pgHeaderTitle')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'dev-pg-run' },
      tDev('pgRunBtn')
    )
  );
}

function MerchantsConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tMerch = useTranslations('merchants');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement(
      'span',
      { 'data-probe': 'merch-search' },
      tMerch('searchPlaceholder')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'merch-safe' },
      tMerch('verifiedSafeBadge')
    )
  );
}

describe('ClientMessagesDeltaProvider & mergeClientMessageDelta (DOS/Rate#4765)', () => {
  it('wires ClientMessages.tsx through pickClientMessagesDelta and ClientMessagesDeltaProvider', () => {
    const src = readFileSync(clientMessagesPath, 'utf8');
    assert.match(src, /\bpickClientMessagesDelta\b/);
    assert.match(src, /\bClientMessagesDeltaProvider\b/);
    assert.doesNotMatch(src, /\bNextIntlClientProvider\b/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
  });

  it('deep-merges delta onto shared messages without mutating inputs or allowing prototype pollution', () => {
    const parent = {
      rate: { nav: { home: 'Home' } },
      deals: { radarBadgeGenuine: 'Genuine -{pct}%' },
    };
    const delta = JSON.parse(
      '{"deals":{"couponsCopyBtn":"Copy code"},"__proto__":{"polluted":true},"constructor":{"bad":1}}'
    ) as Record<string, unknown>;

    const merged = mergeClientMessageDelta(parent, delta);
    assert.deepEqual(merged, {
      rate: { nav: { home: 'Home' } },
      deals: {
        radarBadgeGenuine: 'Genuine -{pct}%',
        couponsCopyBtn: 'Copy code',
      },
    });
    assert.equal(Object.hasOwn(parent.deals, 'couponsCopyBtn'), false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    // Cycle safety
    const cyclic: Record<string, unknown> = { deals: { ok: 'yes' } };
    cyclic.self = cyclic;
    const cyclicMerged = mergeClientMessageDelta(parent, cyclic);
    assert.equal((cyclicMerged.deals as Record<string, unknown>).ok, 'yes');
  });

  it('merges route deltas onto root LocaleLayout shared provider across en and vi with >= 6 KB savings', () => {
    for (const locale of ['en', 'vi'] as const) {
      const catalog = CATALOGS[locale];
      const shared = pickClientMessages(catalog, 'shared');

      for (const scope of ['deals', 'leaderboard'] as const) {
        const legacy = pickClientMessages(catalog, scope);
        const delta = pickClientMessagesDelta(catalog, scope);
        const legacyBytes = Buffer.byteLength(JSON.stringify(legacy), 'utf8');
        const deltaBytes = Buffer.byteLength(JSON.stringify(delta), 'utf8');
        const savedBytes = legacyBytes - deltaBytes;
        assert.ok(
          savedBytes >= 6_000,
          `${locale}/${scope}: expected >= 6 KB Flight savings, got ${savedBytes} B (legacy=${legacyBytes}, delta=${deltaBytes})`
        );

        // Shared namespaces must never be duplicated in delta
        for (const sharedNs of [
          'rate',
          'errors',
          'compare',
          'watchlist',
          'starRating',
        ]) {
          assert.equal(
            Object.hasOwn(delta, sharedNs),
            false,
            `${locale}/${scope}: delta must omit shared namespace ${sharedNs}`
          );
        }

        const merged = mergeClientMessageDelta(shared, delta);
        const serverOnlyKeys =
          scope === 'deals'
            ? DEALS_SERVER_ONLY_KEYS
            : LEADERBOARD_SERVER_ONLY_KEYS;

        // Every non-server-only key from legacy must exist identically after merge
        const legacyScopeNs = legacy[scope] as Record<string, unknown>;
        const mergedScopeNs = merged[scope] as Record<string, unknown>;
        for (const [k, v] of Object.entries(legacyScopeNs)) {
          if (serverOnlyKeys.has(k)) {
            assert.equal(
              Object.hasOwn(mergedScopeNs, k),
              false,
              `${locale}/${scope}: server-only key ${k} must stay off client`
            );
          } else {
            assert.deepEqual(
              mergedScopeNs[k],
              v,
              `${locale}/${scope}: merged key ${k} must match legacy`
            );
          }
        }
      }

      // SSR integration with nested ClientMessagesDeltaProvider inside root NextIntlClientProvider
      const dealsDelta = pickClientMessagesDelta(catalog, 'deals');
      const dealsHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: shared, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: dealsDelta },
            React.createElement(DealsConsumerProbe)
          )
        )
      );
      assert.match(dealsHtml, /data-probe="nav-home">[^<]+</);
      assert.match(dealsHtml, /data-probe="stars">[^<]+</);
      assert.match(dealsHtml, /data-probe="deals-shared">[^<]+12%[^<]*</);
      assert.match(dealsHtml, /data-probe="deals-delta">[^<]+</);
      assert.match(
        dealsHtml,
        /data-probe="deals-copy-aria">[^<]*SAVE10[^<]*Shopee[^<]*</
      );

      const lbDelta = pickClientMessagesDelta(catalog, 'leaderboard');
      const lbHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: shared, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: lbDelta },
            React.createElement(LeaderboardConsumerProbe)
          )
        )
      );
      assert.match(lbHtml, /data-probe="nav-home">[^<]+</);
      assert.match(lbHtml, /data-probe="lb-hub-btn">[^<]+</);
    }
  });

  it('prunes server-only keys for developers and merchants deltas with >= 28 KB combined savings (DOS/Rate#4785)', () => {
    for (const locale of ['en', 'vi'] as const) {
      const catalog = CATALOGS[locale];
      const shared = pickClientMessages(catalog, 'shared');
      let combinedNamespaceSavings = 0;

      for (const [scope, allowKeys] of [
        ['developers', DEVELOPERS_CLIENT_KEYS],
        ['merchants', MERCHANTS_DIRECTORY_CLIENT_KEYS],
      ] as const) {
        const legacy = pickClientMessages(catalog, scope);
        const delta = pickClientMessagesDelta(catalog, scope);
        const legacyNs = legacy[scope] as Record<string, unknown>;
        const deltaNs = delta[scope] as Record<string, unknown>;
        const legacyNsBytes = Buffer.byteLength(
          JSON.stringify(legacyNs),
          'utf8'
        );
        const deltaNsBytes = Buffer.byteLength(JSON.stringify(deltaNs), 'utf8');
        combinedNamespaceSavings += legacyNsBytes - deltaNsBytes;

        for (const sharedNs of [
          'rate',
          'errors',
          'compare',
          'watchlist',
          'starRating',
        ]) {
          assert.equal(
            Object.hasOwn(delta, sharedNs),
            false,
            `${locale}/${scope}: delta must omit shared namespace ${sharedNs}`
          );
        }

        const merged = mergeClientMessageDelta(shared, delta);
        const mergedScopeNs = merged[scope] as Record<string, unknown>;
        for (const [k, v] of Object.entries(legacyNs)) {
          if (allowKeys.has(k)) {
            assert.deepEqual(
              mergedScopeNs[k],
              v,
              `${locale}/${scope}: allowlisted client key ${k} must match legacy`
            );
          } else {
            assert.equal(
              Object.hasOwn(mergedScopeNs, k),
              false,
              `${locale}/${scope}: non-client key ${k} must stay off client`
            );
          }
        }
      }

      assert.ok(
        combinedNamespaceSavings >= (locale === 'vi' ? 32_000 : 27_500),
        `${locale}: expected >= ${locale === 'vi' ? '32' : '27.5'} KB combined developers+merchants savings, got ${combinedNamespaceSavings} B`
      );

      const devHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: shared, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: pickClientMessagesDelta(catalog, 'developers') },
            React.createElement(DevelopersConsumerProbe)
          )
        )
      );
      assert.match(devHtml, /data-probe="nav-home">[^<]+</);
      assert.match(devHtml, /data-probe="dev-pg-title">[^<]+</);
      assert.match(devHtml, /data-probe="dev-pg-run">[^<]+</);

      const merchHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: shared, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: pickClientMessagesDelta(catalog, 'merchants') },
            React.createElement(MerchantsConsumerProbe)
          )
        )
      );
      assert.match(merchHtml, /data-probe="nav-home">[^<]+</);
      assert.match(merchHtml, /data-probe="merch-search">[^<]+</);
      assert.match(merchHtml, /data-probe="merch-safe">[^<]+</);
    }
  });

  it('reconstructs exact legacy parity for all other route scopes when merged onto shared', () => {
    const otherScopes: readonly ClientMessageScope[] = [
      'rewards',
      'requests',
      'reviewers',
      'auth',
      'merchantProfile',
      'watchlist',
      'emailPreferences',
      'emailUnsubscribed',
      'contact',
      'home',
    ];
    for (const locale of ['en', 'vi'] as const) {
      const catalog = CATALOGS[locale];
      const shared = pickClientMessages(catalog, 'shared');
      for (const scope of otherScopes) {
        const legacy = pickClientMessages(catalog, scope);
        const delta = pickClientMessagesDelta(catalog, scope);
        assert.deepEqual(
          mergeClientMessageDelta(shared, delta),
          legacy,
          `${locale}/${scope}: mergeClientMessageDelta(shared, delta) must equal pickClientMessages`
        );
      }
    }
  });
});
