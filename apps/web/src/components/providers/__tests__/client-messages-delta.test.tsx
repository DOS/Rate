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
  AUTH_PORTAL_SERVER_ONLY_KEYS,
  DEALS_SERVER_ONLY_KEYS,
  DEVELOPERS_CLIENT_KEYS,
  EMAIL_PREFERENCES_SERVER_ONLY_KEYS,
  EMAIL_UNSUBSCRIBED_SERVER_ONLY_KEYS,
  HERO_PRICE_VERDICT_KEYS,
  LEADERBOARD_SERVER_ONLY_KEYS,
  MERCHANTS_DIRECTORY_CLIENT_KEYS,
  REQUESTS_SERVER_ONLY_KEYS,
  REVIEWERS_SERVER_ONLY_KEYS,
  REWARDS_SERVER_ONLY_KEYS,
  WATCHLIST_ROUTE_OMIT_KEYS,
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
  readonly onError?: (error: Error) => void;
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

function ContactConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tHero = useTranslations('heroSearch');
  const tVerdict = useTranslations('priceVerdict');
  const tStatic = useTranslations('staticPages');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement(
      'span',
      { 'data-probe': 'hero-search' },
      tHero('searchPlaceholder')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'verdict-genuine' },
      tVerdict('labelGenuine')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'quarantine-title' },
      tStatic('quarantineTitle')
    )
  );
}

function ReviewersConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tRev = useTranslations('reviewers');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement(
      'span',
      { 'data-probe': 'rev-rank' },
      tRev('rank.gold')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'rev-source' },
      tRev('sourceKind.lab_benchmark')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'rev-recent' },
      tRev('recentReviewsTitle')
    )
  );
}

function WatchlistConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tWl = useTranslations('watchlist');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement(
      'span',
      { 'data-probe': 'wl-shared-qt' },
      tWl('quickToggleBtnUnwatched')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'wl-hero-title' },
      tWl('heroTitle', { count: 2 })
    ),
    React.createElement(
      'span',
      { 'data-probe': 'wl-target-label' },
      tWl('targetInputLabel')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'wl-drawer-sort' },
      tWl('intentDrawerSortDefault')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'wl-combo-err' },
      tWl('comboFetchError')
    )
  );
}

function RewardsConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tRew = useTranslations('rewards');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement('span', { 'data-probe': 'rew-title' }, tRew('title')),
    React.createElement(
      'span',
      { 'data-probe': 'rew-tier' },
      tRew('tiers.diamond')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'rew-ledger' },
      tRew('ledger.types.other')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'rew-spend' },
      tRew('spend.items.dos_ai_credit')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'rew-quest' },
      tRew('quests.items.weekly_verified_review')
    )
  );
}

function RequestsConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tReq = useTranslations('requests');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement(
      'span',
      { 'data-probe': 'req-submit' },
      tReq('submitBtn')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'req-sort-hot' },
      tReq('sortHot')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'req-cta' },
      tReq('writeReviewCta')
    )
  );
}

function AuthConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tAuth = useTranslations('authPortal');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement(
      'span',
      { 'data-probe': 'auth-login-title' },
      tAuth('loginTitle')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'auth-tab-otp' },
      tAuth('tabOtp')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'auth-pill-wl' },
      tAuth('pillWatchlist')
    )
  );
}

function EmailPreferencesConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tEp = useTranslations('emailPreferences');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement(
      'span',
      { 'data-probe': 'ep-rate-limited' },
      tEp('saveRateLimited')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'ep-onboarding' },
      tEp('onboardingStatusSent')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'ep-opt-out' },
      tEp('marketingOptOutButton')
    )
  );
}

function EmailUnsubscribedConsumerProbe() {
  const tNav = useTranslations('rate.nav');
  const tEu = useTranslations('emailUnsubscribed');
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-probe': 'nav-home' }, tNav('home')),
    React.createElement(
      'span',
      { 'data-probe': 'eu-ready-title' },
      tEu('readyTitle')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'eu-confirm-btn' },
      tEu('confirmButton')
    ),
    React.createElement(
      'span',
      { 'data-probe': 'eu-dosid-title' },
      tEu('dosIdNoteTitle')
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

  it('prunes server-only keys for contact and reviewers deltas while preserving all client keys (DOS/Rate#4804)', () => {
    for (const locale of ['en', 'vi'] as const) {
      const catalog = CATALOGS[locale];
      const shared = pickClientMessages(catalog, 'shared');

      // Contact scope: prunes 25 PDP-only priceVerdict.o* keys
      const contactLegacy = pickClientMessages(catalog, 'contact');
      const contactDelta = pickClientMessagesDelta(catalog, 'contact');
      const contactMerged = mergeClientMessageDelta(shared, contactDelta);
      const mergedPv = contactMerged.priceVerdict as Record<string, unknown>;
      const legacyPv = contactLegacy.priceVerdict as Record<string, unknown>;
      for (const [k, v] of Object.entries(legacyPv)) {
        if (HERO_PRICE_VERDICT_KEYS.has(k)) {
          assert.deepEqual(
            mergedPv[k],
            v,
            `${locale}/contact: priceVerdict.${k} must match legacy`
          );
        } else {
          assert.equal(
            Object.hasOwn(mergedPv, k),
            false,
            `${locale}/contact: PDP-only priceVerdict.${k} must stay off client`
          );
        }
      }
      assert.deepEqual(contactMerged.heroSearch, contactLegacy.heroSearch);
      assert.deepEqual(contactMerged.staticPages, contactLegacy.staticPages);

      const contactHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: shared, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: contactDelta },
            React.createElement(ContactConsumerProbe)
          )
        )
      );
      assert.match(contactHtml, /data-probe="nav-home">[^<]+</);
      assert.match(contactHtml, /data-probe="hero-search">[^<]+</);
      assert.doesNotMatch(contactHtml, /heroSearch\.searchPlaceholder/);
      assert.match(contactHtml, /data-probe="verdict-genuine">[^<]+</);
      assert.doesNotMatch(contactHtml, /priceVerdict\.labelGenuine/);
      assert.match(contactHtml, /data-probe="quarantine-title">[^<]+</);
      assert.doesNotMatch(contactHtml, /staticPages\.quarantineTitle/);

      // Reviewers scope: prunes 8 server-only meta* keys
      const revLegacy = pickClientMessages(catalog, 'reviewers');
      const revDelta = pickClientMessagesDelta(catalog, 'reviewers');
      const revMerged = mergeClientMessageDelta(shared, revDelta);
      const mergedRev = revMerged.reviewers as Record<string, unknown>;
      const legacyRev = revLegacy.reviewers as Record<string, unknown>;
      for (const [k, v] of Object.entries(legacyRev)) {
        if (REVIEWERS_SERVER_ONLY_KEYS.has(k)) {
          assert.equal(
            Object.hasOwn(mergedRev, k),
            false,
            `${locale}/reviewers: server-only key ${k} must stay off client`
          );
        } else {
          assert.deepEqual(
            mergedRev[k],
            v,
            `${locale}/reviewers: client key ${k} must match legacy`
          );
        }
      }

      const revHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: shared, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: revDelta },
            React.createElement(ReviewersConsumerProbe)
          )
        )
      );
      assert.match(revHtml, /data-probe="nav-home">[^<]+</);
      assert.match(revHtml, /data-probe="rev-rank">[^<]+</);
      assert.doesNotMatch(revHtml, /reviewers\.rank\.gold/);
      assert.match(revHtml, /data-probe="rev-source">[^<]+</);
      assert.doesNotMatch(revHtml, /reviewers\.sourceKind\.lab_benchmark/);
      assert.match(revHtml, /data-probe="rev-recent">[^<]+</);
      assert.doesNotMatch(revHtml, /reviewers\.recentReviewsTitle/);
    }
  });

  it('prunes server-only, unused, and off-route keys for the final 6 scopes while preserving 100% client parity (DOS/Rate#4814)', () => {
    const finalSixSpecs: ReadonlyArray<{
      readonly scope: ClientMessageScope;
      readonly namespace: string;
      readonly omitKeys: ReadonlySet<string>;
      readonly minTotalSaved: Readonly<Record<'en' | 'vi', number>>;
      readonly minNsSaved: Readonly<Record<'en' | 'vi', number>>;
    }> = [
      {
        scope: 'watchlist',
        namespace: 'watchlist',
        omitKeys: WATCHLIST_ROUTE_OMIT_KEYS,
        minTotalSaved: { en: 6_500, vi: 7_200 },
        minNsSaved: { en: 1_000, vi: 1_150 },
      },
      {
        scope: 'rewards',
        namespace: 'rewards',
        omitKeys: REWARDS_SERVER_ONLY_KEYS,
        minTotalSaved: { en: 6_000, vi: 6_600 },
        minNsSaved: { en: 150, vi: 200 },
      },
      {
        scope: 'requests',
        namespace: 'requests',
        omitKeys: REQUESTS_SERVER_ONLY_KEYS,
        minTotalSaved: { en: 6_000, vi: 6_600 },
        minNsSaved: { en: 140, vi: 170 },
      },
      {
        scope: 'auth',
        namespace: 'authPortal',
        omitKeys: AUTH_PORTAL_SERVER_ONLY_KEYS,
        minTotalSaved: { en: 6_100, vi: 6_700 },
        minNsSaved: { en: 220, vi: 270 },
      },
      {
        scope: 'emailPreferences',
        namespace: 'emailPreferences',
        omitKeys: EMAIL_PREFERENCES_SERVER_ONLY_KEYS,
        minTotalSaved: { en: 6_000, vi: 6_600 },
        minNsSaved: { en: 120, vi: 150 },
      },
      {
        scope: 'emailUnsubscribed',
        namespace: 'emailUnsubscribed',
        omitKeys: EMAIL_UNSUBSCRIBED_SERVER_ONLY_KEYS,
        minTotalSaved: { en: 6_000, vi: 6_600 },
        minNsSaved: { en: 100, vi: 120 },
      },
    ];

    const strictOnError = (err: Error) => {
      throw err;
    };

    for (const locale of ['en', 'vi'] as const) {
      const catalog = CATALOGS[locale];
      const shared = pickClientMessages(catalog, 'shared');

      for (const spec of finalSixSpecs) {
        const legacy = pickClientMessages(catalog, spec.scope);
        const delta = pickClientMessagesDelta(catalog, spec.scope);
        const totalSaved =
          Buffer.byteLength(JSON.stringify(legacy), 'utf8') -
          Buffer.byteLength(JSON.stringify(delta), 'utf8');
        assert.ok(
          totalSaved >= spec.minTotalSaved[locale],
          `${locale}/${spec.scope}: expected >= ${spec.minTotalSaved[locale]} B total savings, got ${totalSaved} B`
        );

        const legacyNs = legacy[spec.namespace] as Record<string, unknown>;
        const deltaNs = delta[spec.namespace] as Record<string, unknown>;
        const nsSaved =
          Buffer.byteLength(JSON.stringify(legacyNs), 'utf8') -
          Buffer.byteLength(JSON.stringify(deltaNs), 'utf8');
        assert.ok(
          nsSaved >= spec.minNsSaved[locale],
          `${locale}/${spec.scope}: expected >= ${spec.minNsSaved[locale]} B namespace savings, got ${nsSaved} B`
        );

        // Shared namespaces outside the route's own namespace must never be duplicated in delta
        for (const sharedNs of [
          'rate',
          'errors',
          'compare',
          'deals',
          'starRating',
        ]) {
          assert.equal(
            Object.hasOwn(delta, sharedNs),
            false,
            `${locale}/${spec.scope}: delta must omit shared namespace ${sharedNs}`
          );
        }

        const merged = mergeClientMessageDelta(shared, delta);
        const mergedNs = merged[spec.namespace] as Record<string, unknown>;
        for (const [k, v] of Object.entries(legacyNs)) {
          if (spec.omitKeys.has(k)) {
            assert.equal(
              Object.hasOwn(mergedNs, k),
              false,
              `${locale}/${spec.scope}: omitted key ${k} must stay off client`
            );
          } else {
            assert.deepEqual(
              mergedNs[k],
              v,
              `${locale}/${spec.scope}: active client key ${k} must match legacy after merge`
            );
          }
        }
      }

      // SSR consumer probes across all 6 pruned scopes inside nested ClientMessagesDeltaProvider
      const wlHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: shared,
            timeZone: 'Asia/Ho_Chi_Minh',
            onError: strictOnError,
          },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: pickClientMessagesDelta(catalog, 'watchlist') },
            React.createElement(WatchlistConsumerProbe)
          )
        )
      );
      assert.match(wlHtml, /data-probe="nav-home">[^<]+</);
      assert.match(wlHtml, /data-probe="wl-shared-qt">[^<]+</);
      assert.match(wlHtml, /data-probe="wl-hero-title">[^<]*2[^<]*</);
      assert.match(wlHtml, /data-probe="wl-target-label">[^<]+</);
      assert.match(wlHtml, /data-probe="wl-drawer-sort">[^<]+</);
      assert.match(wlHtml, /data-probe="wl-combo-err">[^<]+</);

      const rewHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: shared,
            timeZone: 'Asia/Ho_Chi_Minh',
            onError: strictOnError,
          },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: pickClientMessagesDelta(catalog, 'rewards') },
            React.createElement(RewardsConsumerProbe)
          )
        )
      );
      assert.match(rewHtml, /data-probe="nav-home">[^<]+</);
      assert.match(rewHtml, /data-probe="rew-title">[^<]+</);
      assert.match(rewHtml, /data-probe="rew-tier">[^<]+</);
      assert.match(rewHtml, /data-probe="rew-ledger">[^<]+</);
      assert.match(rewHtml, /data-probe="rew-spend">[^<]+</);
      assert.match(rewHtml, /data-probe="rew-quest">[^<]+</);

      const reqHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: shared,
            timeZone: 'Asia/Ho_Chi_Minh',
            onError: strictOnError,
          },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: pickClientMessagesDelta(catalog, 'requests') },
            React.createElement(RequestsConsumerProbe)
          )
        )
      );
      assert.match(reqHtml, /data-probe="nav-home">[^<]+</);
      assert.match(reqHtml, /data-probe="req-submit">[^<]+</);
      assert.match(reqHtml, /data-probe="req-sort-hot">[^<]+</);
      assert.match(reqHtml, /data-probe="req-cta">[^<]+</);

      const authHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: shared,
            timeZone: 'Asia/Ho_Chi_Minh',
            onError: strictOnError,
          },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: pickClientMessagesDelta(catalog, 'auth') },
            React.createElement(AuthConsumerProbe)
          )
        )
      );
      assert.match(authHtml, /data-probe="nav-home">[^<]+</);
      assert.match(authHtml, /data-probe="auth-login-title">[^<]+</);
      assert.match(authHtml, /data-probe="auth-tab-otp">[^<]+</);
      assert.match(authHtml, /data-probe="auth-pill-wl">[^<]+</);

      const epHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: shared,
            timeZone: 'Asia/Ho_Chi_Minh',
            onError: strictOnError,
          },
          React.createElement(
            ClientMessagesDeltaProvider,
            {
              messages: pickClientMessagesDelta(catalog, 'emailPreferences'),
            },
            React.createElement(EmailPreferencesConsumerProbe)
          )
        )
      );
      assert.match(epHtml, /data-probe="nav-home">[^<]+</);
      assert.match(epHtml, /data-probe="ep-rate-limited">[^<]+</);
      assert.match(epHtml, /data-probe="ep-onboarding">[^<]+</);
      assert.match(epHtml, /data-probe="ep-opt-out">[^<]+</);

      const euHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: shared,
            timeZone: 'Asia/Ho_Chi_Minh',
            onError: strictOnError,
          },
          React.createElement(
            ClientMessagesDeltaProvider,
            {
              messages: pickClientMessagesDelta(catalog, 'emailUnsubscribed'),
            },
            React.createElement(EmailUnsubscribedConsumerProbe)
          )
        )
      );
      assert.match(euHtml, /data-probe="nav-home">[^<]+</);
      assert.match(euHtml, /data-probe="eu-ready-title">[^<]+</);
      assert.match(euHtml, /data-probe="eu-confirm-btn">[^<]+</);
      assert.match(euHtml, /data-probe="eu-dosid-title">[^<]+</);
    }
  });

  it('reconstructs exact legacy parity for all other route scopes when merged onto shared', () => {
    const otherScopes: readonly ClientMessageScope[] = [
      'merchantProfile',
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
