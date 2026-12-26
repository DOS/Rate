import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import {
  CLIENT_MESSAGE_SCOPES,
  pickClientMessages,
} from '../../../lib/client-messages';
import { isKnownHtmlOnlyPagePath } from '../../../lib/markdown-view';
import {
  EmailPreferencesCard,
  formatPreferenceTimestamp,
  isSchemaNotReadyErrorPayload,
  mergeEmailPreferencesPatchPayload,
  parseEmailPreferencesPayload,
  resolveMarketingBadgeVariant,
  resolveOnboardingBadgeVariant,
  type EmailPreferencesData,
} from '../EmailPreferencesCard';
import { EmailUnsubscribeCard } from '../EmailUnsubscribeCard';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const LOCALES = ['vi', 'en'] as const;

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return (locale === 'vi' ? viMessages : enMessages) as unknown as Record<
    string,
    unknown
  >;
}

const LEGACY_BOOTSTRAP_CLASS_PATTERNS: ReadonlyArray<
  readonly [string, RegExp]
> = [
  [
    'btn-* / btn',
    /(?:^|\s)btn(?:-(?:sm|primary|secondary|outline-\w+))?(?=\s|$)/,
  ],
  ['alert-*', /\balert(?:-(?:light|dismissible|danger|success|warning))?\b/],
  ['d-flex / d-grid / d-none', /\bd-(?:inline-)?(?:flex|grid|block|none)\b/],
  ['bg-light / bg-white / bg-dark', /\bbg-(?:light|white|dark)\b/],
  ['shadow-sm', /\bshadow-sm\b/],
  ['rounded-3 / rounded-4 / rounded-pill', /\brounded-(?:3|4|pill|circle)\b/],
];

function extractSourceClassStrings(src: string): string[] {
  const classes: string[] = [];
  for (const match of src.matchAll(/\bclassName\s*=\s*"([^"]*)"/g)) {
    classes.push(match[1] ?? '');
  }
  for (const match of src.matchAll(/\bclassName\s*=\s*\{([\s\S]*?)\}/g)) {
    const expr = match[1] ?? '';
    for (const lit of expr.matchAll(/['"`]([^'"`]+)['"`]/g)) {
      classes.push(lit[1] ?? '');
    }
  }
  return classes;
}

describe('EmailPreferencesCard parsers and state helpers (DOS/Rate#4463)', () => {
  it('parses a complete authenticated GET payload and drops unknown/PII keys', () => {
    const parsed = parseEmailPreferencesPayload({
      ok: true,
      schemaReady: true,
      email: 'secret@example.com',
      userId: 'user-123',
      preferences: {
        marketingOptIn: true,
        marketingUnsubscribedAt: null,
        updatedAt: '2026-12-19T08:30:00.000Z',
      },
      onboardingEmail: {
        status: 'sent',
        locale: 'vi',
        sentAt: '2026-12-18T10:15:00.000Z',
        updatedAt: '2026-12-18T10:15:05.000Z',
        claim_nonce: 'should-be-ignored',
        provider_message_id: 'should-be-ignored',
      },
      activePriceAlerts: 4,
    });

    assert.deepEqual(parsed, {
      schemaReady: true,
      marketingOptIn: true,
      marketingUnsubscribedAt: null,
      updatedAt: '2026-12-19T08:30:00.000Z',
      onboardingEmail: {
        status: 'sent',
        locale: 'vi',
        sentAt: '2026-12-18T10:15:00.000Z',
        updatedAt: '2026-12-18T10:15:05.000Z',
      },
      activePriceAlerts: 4,
    });
    assert.equal(Object.hasOwn(parsed!, 'email'), false);
    assert.equal(Object.hasOwn(parsed!.onboardingEmail!, 'claim_nonce'), false);
  });

  it('parses pre-Prod schemaReady: false payload with snake_case timestamps and bounds alert counts', () => {
    const parsed = parseEmailPreferencesPayload({
      ok: true,
      schemaReady: false,
      preferences: {
        marketingOptIn: false,
        marketing_unsubscribed_at: '2026-12-19T12:00:00.000Z',
        updated_at: '2026-12-19T12:00:00.000Z',
      },
      onboardingEmail: {
        status: 'pending',
        locale: 'en-US',
        sent_at: null,
        updated_at: '2026-12-19T11:00:00.000Z',
      },
      activePriceAlerts: 999_999_999,
    });

    assert.deepEqual(parsed, {
      schemaReady: false,
      marketingOptIn: false,
      marketingUnsubscribedAt: '2026-12-19T12:00:00.000Z',
      updatedAt: '2026-12-19T12:00:00.000Z',
      onboardingEmail: {
        status: 'pending',
        locale: 'en-US',
        sentAt: null,
        updatedAt: '2026-12-19T11:00:00.000Z',
      },
      activePriceAlerts: 100_000,
    });
  });

  it('preserves tri-state marketingOptIn: null during schema rollout instead of coercing to true', () => {
    const parsedNull = parseEmailPreferencesPayload({
      ok: true,
      schemaReady: false,
      preferences: {
        marketingOptIn: null,
        marketingUnsubscribedAt: null,
        updatedAt: null,
      },
      onboardingEmail: null,
      activePriceAlerts: 2,
    });

    assert.deepEqual(parsedNull, {
      schemaReady: false,
      marketingOptIn: null,
      marketingUnsubscribedAt: null,
      updatedAt: null,
      onboardingEmail: null,
      activePriceAlerts: 2,
    });

    const parsedMissing = parseEmailPreferencesPayload({
      ok: true,
      schemaReady: false,
      preferences: {
        marketingUnsubscribedAt: null,
        updatedAt: null,
      },
      onboardingEmail: null,
      activePriceAlerts: 0,
    });
    assert.equal(parsedMissing?.marketingOptIn, null);
  });

  it('rejects malformed payloads and sanitizes invalid values safely', () => {
    assert.equal(parseEmailPreferencesPayload(null), null);
    assert.equal(parseEmailPreferencesPayload([]), null);
    assert.equal(parseEmailPreferencesPayload({ ok: true }), null);

    const parsed = parseEmailPreferencesPayload({
      schemaReady: true,
      preferences: {
        marketingOptIn: true,
        marketingUnsubscribedAt: 'not-a-date',
        updatedAt: '2026-12-19T00:00:00Z\u0000',
      },
      onboardingEmail: {
        status: 'hacked',
        locale: '../bad',
        sentAt: 'invalid',
      },
      activePriceAlerts: -5,
    });

    assert.deepEqual(parsed, {
      schemaReady: true,
      marketingOptIn: true,
      marketingUnsubscribedAt: null,
      updatedAt: null,
      onboardingEmail: null,
      activePriceAlerts: null,
    });

    for (const invalidAlerts of [
      null,
      undefined,
      -0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '3',
      {},
    ]) {
      const payload: Record<string, unknown> = {
        schemaReady: true,
        preferences: { marketingOptIn: true },
        onboardingEmail: null,
      };
      if (invalidAlerts !== undefined) {
        payload.activePriceAlerts = invalidAlerts;
      }
      const res = parseEmailPreferencesPayload(payload);
      assert.equal(
        res?.activePriceAlerts,
        null,
        `expected activePriceAlerts: null for ${String(invalidAlerts)}`
      );
    }

    const parsedZero = parseEmailPreferencesPayload({
      schemaReady: true,
      preferences: { marketingOptIn: true },
      onboardingEmail: null,
      activePriceAlerts: 0,
    });
    assert.equal(Object.is(parsedZero?.activePriceAlerts, 0), true);
  });

  it('merges PATCH responses without dropping existing onboarding or watchlist summaries', () => {
    const existing: EmailPreferencesData = {
      schemaReady: true,
      marketingOptIn: true,
      marketingUnsubscribedAt: null,
      updatedAt: '2026-12-18T00:00:00.000Z',
      onboardingEmail: {
        status: 'sent',
        locale: 'vi',
        sentAt: '2026-12-17T08:00:00.000Z',
        updatedAt: '2026-12-17T08:00:05.000Z',
      },
      activePriceAlerts: 2,
    };

    const merged = mergeEmailPreferencesPatchPayload(
      existing,
      {
        ok: true,
        persistedVia: 'rpc',
        preferences: {
          marketingOptIn: false,
          marketingUnsubscribedAt: '2026-12-19T09:00:00.000Z',
          updatedAt: '2026-12-19T09:00:00.000Z',
        },
      },
      false
    );

    assert.equal(merged.marketingOptIn, false);
    assert.equal(merged.marketingUnsubscribedAt, '2026-12-19T09:00:00.000Z');
    assert.equal(merged.updatedAt, '2026-12-19T09:00:00.000Z');
    assert.deepEqual(merged.onboardingEmail, existing.onboardingEmail);
    assert.equal(merged.activePriceAlerts, 2);

    const rolloutUnknown: EmailPreferencesData = {
      schemaReady: false,
      marketingOptIn: null,
      marketingUnsubscribedAt: null,
      updatedAt: null,
      onboardingEmail: null,
      activePriceAlerts: 1,
    };
    const mergedWebhookOptOut = mergeEmailPreferencesPatchPayload(
      rolloutUnknown,
      {
        ok: true,
        schemaReady: false,
        persistedVia: 'webhook',
        preferences: {
          marketingOptIn: false,
          marketingUnsubscribedAt: '2026-12-20T01:30:00.000Z',
          updatedAt: '2026-12-20T01:30:00.000Z',
        },
      },
      false
    );
    assert.equal(mergedWebhookOptOut.schemaReady, false);
    assert.equal(mergedWebhookOptOut.marketingOptIn, false);
    assert.equal(
      mergedWebhookOptOut.marketingUnsubscribedAt,
      '2026-12-20T01:30:00.000Z'
    );
    assert.equal(mergedWebhookOptOut.activePriceAlerts, 1);

    const mergedNullPatch = mergeEmailPreferencesPatchPayload(
      rolloutUnknown,
      {
        ok: true,
        schemaReady: false,
        preferences: { marketingOptIn: null },
      },
      false
    );
    assert.equal(mergedNullPatch.marketingOptIn, false);

    // Omitted activePriceAlerts preserves current null, explicit null clears count, explicit valid count updates cleanly
    const existingNullAlerts: EmailPreferencesData = {
      ...existing,
      activePriceAlerts: null,
    };
    const preservedNull = mergeEmailPreferencesPatchPayload(
      existingNullAlerts,
      {
        ok: true,
        persistedVia: 'rpc',
        preferences: { marketingOptIn: false },
      },
      false
    );
    assert.equal(preservedNull.activePriceAlerts, null);

    const explicitNullUpdate = mergeEmailPreferencesPatchPayload(
      existing,
      {
        ok: true,
        persistedVia: 'rpc',
        preferences: { marketingOptIn: false },
        activePriceAlerts: null,
      },
      false
    );
    assert.equal(explicitNullUpdate.activePriceAlerts, null);

    const explicitZeroUpdate = mergeEmailPreferencesPatchPayload(
      existingNullAlerts,
      {
        ok: true,
        persistedVia: 'rpc',
        preferences: { marketingOptIn: true },
        activePriceAlerts: 0,
      },
      true
    );
    assert.equal(Object.is(explicitZeroUpdate.activePriceAlerts, 0), true);

    const explicitCountUpdate = mergeEmailPreferencesPatchPayload(
      existingNullAlerts,
      {
        ok: true,
        persistedVia: 'rpc',
        preferences: { marketingOptIn: true },
        activePriceAlerts: 7,
      },
      true
    );
    assert.equal(explicitCountUpdate.activePriceAlerts, 7);
  });

  it('detects SCHEMA_NOT_READY 503 error payloads accurately', () => {
    assert.equal(
      isSchemaNotReadyErrorPayload({
        ok: false,
        code: 'SCHEMA_NOT_READY',
        schemaReady: false,
      }),
      true
    );
    assert.equal(isSchemaNotReadyErrorPayload({ schemaReady: false }), true);
    assert.equal(
      isSchemaNotReadyErrorPayload({ ok: false, code: 'UPSTREAM_ERROR' }),
      false
    );
    assert.equal(isSchemaNotReadyErrorPayload(null), false);
  });

  it('formats timestamps and resolves onboarding badge variants cleanly', () => {
    assert.ok(formatPreferenceTimestamp('2026-12-19T10:30:00.000Z', 'en'));
    assert.ok(formatPreferenceTimestamp('2026-12-19T10:30:00.000Z', 'vi'));
    assert.equal(formatPreferenceTimestamp('not-a-timestamp', 'en'), null);
    assert.equal(formatPreferenceTimestamp(null, 'vi'), null);

    assert.equal(resolveMarketingBadgeVariant(true), 'success');
    assert.equal(resolveMarketingBadgeVariant(false), 'secondary');
    assert.equal(resolveMarketingBadgeVariant(null), 'info');

    assert.equal(resolveOnboardingBadgeVariant('sent'), 'success');
    assert.equal(resolveOnboardingBadgeVariant('pending'), 'info');
    assert.equal(resolveOnboardingBadgeVariant('sending'), 'info');
    assert.equal(resolveOnboardingBadgeVariant('failed'), 'danger');
    assert.equal(resolveOnboardingBadgeVariant('skipped'), 'secondary');
    assert.equal(resolveOnboardingBadgeVariant('unknown'), 'secondary');
    assert.equal(resolveOnboardingBadgeVariant(null), 'secondary');
  });
});

describe('EmailPreferencesCard & EmailUnsubscribeCard SSR rendering (DOS/Rate#4463)', () => {
  it('renders loading, signed-out, error, authenticated, and schemaReady:false states across vi and en', () => {
    for (const locale of LOCALES) {
      const fullMsgs = messagesForLocale(locale);
      const scopedMsgs = pickClientMessages(fullMsgs, 'emailPreferences');

      const renderView = (
        initialState: React.ComponentProps<
          typeof EmailPreferencesCard
        >['initialState']
      ) =>
        renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: scopedMsgs },
            React.createElement(EmailPreferencesCard, { initialState })
          )
        );

      const loadingHtml = renderView({ kind: 'loading' });
      assert.ok(loadingHtml.includes('aria-busy="true"'));
      assert.ok(
        loadingHtml.includes('data-testid="email-preferences-loading"')
      );

      const signedOutHtml = renderView({ kind: 'signed_out' });
      assert.ok(
        signedOutHtml.includes(
          'href="/login?callbackUrl=%2Femail%2Fpreferences"'
        ) ||
          signedOutHtml.includes(
            'href="/en/login?callbackUrl=%2Femail%2Fpreferences"'
          )
      );
      assert.ok(signedOutHtml.includes('no-reply@dos.me'));
      assert.ok(
        signedOutHtml.includes('data-testid="email-preferences-dosid-note"')
      );

      const errorHtml = renderView({ kind: 'error' });
      assert.ok(errorHtml.includes('no-reply@dos.me'));
      assert.ok(errorHtml.includes('support@rate.vn'));

      const readyHtml = renderView({
        kind: 'ready',
        data: {
          schemaReady: true,
          marketingOptIn: true,
          marketingUnsubscribedAt: null,
          updatedAt: '2026-12-19T08:00:00.000Z',
          onboardingEmail: {
            status: 'sent',
            locale,
            sentAt: '2026-12-18T08:00:00.000Z',
            updatedAt: '2026-12-18T08:00:05.000Z',
          },
          activePriceAlerts: 3,
        },
      });
      assert.ok(readyHtml.includes('role="switch"'));
      assert.ok(readyHtml.includes('aria-checked="true"'));
      assert.ok(
        readyHtml.includes('data-testid="email-preferences-onboarding"')
      );
      assert.ok(
        readyHtml.includes('data-testid="email-preferences-watchlist"')
      );
      assert.ok(
        readyHtml.includes('href="/watchlist"') ||
          readyHtml.includes('href="/en/watchlist"')
      );
      assert.ok(
        readyHtml.includes('data-testid="email-preferences-watchlist-count"')
      );
      assert.ok(readyHtml.includes('3'));
      assert.ok(readyHtml.includes('no-reply@dos.me'));
      assert.equal(
        readyHtml.includes('data-testid="email-preferences-rollout-banner"'),
        false
      );

      const rolloutHtml = renderView({
        kind: 'ready',
        data: {
          schemaReady: false,
          marketingOptIn: null,
          marketingUnsubscribedAt: null,
          updatedAt: null,
          onboardingEmail: null,
          activePriceAlerts: 0,
        },
      });
      const expectedZeroAlertsLabel =
        locale === 'vi'
          ? 'Chưa có cảnh báo giá nào đang bật'
          : 'No active price alerts';
      const expectedUnavailableLabel =
        locale === 'vi' ? 'Chưa rõ trạng thái' : 'Status unavailable';
      assert.ok(
        rolloutHtml.includes('data-testid="email-preferences-rollout-banner"')
      );
      assert.ok(
        rolloutHtml.includes(
          'data-testid="email-preferences-watchlist-count"'
        ) && rolloutHtml.includes(expectedZeroAlertsLabel),
        `${locale}: genuine activePriceAlerts: 0 must render zero-count badge`
      );
      assert.ok(
        rolloutHtml.includes(
          'data-testid="email-preferences-marketing-status"'
        ) && rolloutHtml.includes(expectedUnavailableLabel)
      );
      assert.ok(
        rolloutHtml.includes(
          'data-testid="email-preferences-marketing-unknown-note"'
        )
      );
      assert.ok(
        rolloutHtml.includes('data-testid="email-preferences-opt-out-button"')
      );
      assert.equal(
        rolloutHtml.includes('role="switch"'),
        false,
        `${locale}: marketingOptIn: null must not render a binary switch`
      );
      assert.equal(
        rolloutHtml.includes('aria-checked="true"'),
        false,
        `${locale}: marketingOptIn: null must not claim subscribed state`
      );

      // activePriceAlerts: null hides the count badge while keeping watchlist card copy and CTA link visible
      const nullAlertsHtml = renderView({
        kind: 'ready',
        data: {
          schemaReady: true,
          marketingOptIn: true,
          marketingUnsubscribedAt: null,
          updatedAt: '2026-12-19T08:00:00.000Z',
          onboardingEmail: null,
          activePriceAlerts: null,
        },
      });
      const emailPrefsMsgs = fullMsgs.emailPreferences as Record<
        string,
        string
      >;
      assert.ok(
        nullAlertsHtml.includes('data-testid="email-preferences-watchlist"')
      );
      assert.ok(nullAlertsHtml.includes(emailPrefsMsgs.watchlistTitle!));
      assert.ok(nullAlertsHtml.includes(emailPrefsMsgs.watchlistDescription!));
      assert.ok(
        nullAlertsHtml.includes('href="/watchlist"') ||
          nullAlertsHtml.includes('href="/en/watchlist"')
      );
      assert.equal(
        nullAlertsHtml.includes(
          'data-testid="email-preferences-watchlist-count"'
        ),
        false,
        `${locale}: activePriceAlerts: null must omit the count badge`
      );
      assert.equal(
        nullAlertsHtml.includes(expectedZeroAlertsLabel),
        false,
        `${locale}: activePriceAlerts: null must not display a false 0 alerts badge`
      );
    }
  });

  it('renders secondary /email/preferences link in EmailUnsubscribeCard for vi, en, and Czech override', () => {
    for (const locale of LOCALES) {
      const fullMsgs = messagesForLocale(locale);
      const scopedMsgs = pickClientMessages(fullMsgs, 'emailUnsubscribed');
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: scopedMsgs },
          React.createElement(EmailUnsubscribeCard, {
            initialState: 'confirmed',
          })
        )
      );
      assert.ok(
        html.includes('href="/email/preferences"') ||
          html.includes('href="/en/email/preferences"'),
        `${locale}: EmailUnsubscribeCard must link to /email/preferences`
      );
    }

    const csMsgs = pickClientMessages(
      messagesForLocale('vi'),
      'emailUnsubscribed'
    );
    const csHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'vi', timeZone: 'Asia/Ho_Chi_Minh', messages: csMsgs },
        React.createElement(EmailUnsubscribeCard, {
          initialState: 'confirmed',
          overrideLang: 'cs',
        })
      )
    );
    assert.ok(csHtml.includes('Spravovat nastavení e-mailů'));
    assert.ok(csHtml.includes('href="/email/preferences"'));
  });
});

describe('Email preferences routing, i18n parity, and design guards (DOS/Rate#4463)', () => {
  it('registers emailPreferences client message scope and HTML-only markdown path', () => {
    assert.deepEqual(CLIENT_MESSAGE_SCOPES.emailPreferences, [
      'emailPreferences',
    ]);
    const pickedEn = pickClientMessages(
      enMessages as unknown as Record<string, unknown>,
      'emailPreferences'
    );
    assert.deepEqual(pickedEn.emailPreferences, enMessages.emailPreferences);
    assert.equal(isKnownHtmlOnlyPagePath('/email/preferences'), true);
  });

  it('keeps exact key parity between en.json and vi.json with zero em/en-dashes or /10 ratings', () => {
    const enPrefs = enMessages.emailPreferences as Record<string, string>;
    const viPrefs = viMessages.emailPreferences as Record<string, string>;
    assert.deepEqual(
      Object.keys(viPrefs).sort(),
      Object.keys(enPrefs).sort(),
      'emailPreferences keys must match between en.json and vi.json'
    );

    const enUnsub = enMessages.emailUnsubscribed as Record<string, string>;
    const viUnsub = viMessages.emailUnsubscribed as Record<string, string>;
    assert.deepEqual(
      Object.keys(viUnsub).sort(),
      Object.keys(enUnsub).sort(),
      'emailUnsubscribed keys must match between en.json and vi.json'
    );
    assert.ok(enMessages.watchlist.emailPreferencesBtn);
    assert.ok(viMessages.watchlist.emailPreferencesBtn);

    for (const [label, obj] of [
      ['en.emailPreferences', enPrefs],
      ['vi.emailPreferences', viPrefs],
      ['en.emailUnsubscribed', enUnsub],
      ['vi.emailUnsubscribed', viUnsub],
    ] as const) {
      for (const [key, value] of Object.entries(obj)) {
        assert.equal(
          typeof value === 'string' && value.trim().length > 0,
          true,
          `${label}.${key} must be a non-empty string`
        );
        assert.doesNotMatch(
          value,
          /[\u2013\u2014]|&[mn]dash;/i,
          `${label}.${key} must not contain em/en-dashes`
        );
        assert.doesNotMatch(
          value,
          /\/\s*10\b|\bout of 10\b|thang 10/i,
          `${label}.${key} must not contain /10 ratings`
        );
      }
    }
  });

  it('enforces page metadata, pure Tailwind v4 tokens, zero hex colors, and zero em-dashes', () => {
    const pageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/email/preferences/page.tsx'),
      'utf8'
    );
    const cardSrc = readFileSync(
      join(webSrcDir, 'components/email/EmailPreferencesCard.tsx'),
      'utf8'
    );

    assert.match(pageSrc, /export const dynamic = ['"]force-dynamic['"];/);
    assert.match(
      pageSrc,
      /robots:\s*\{\s*index:\s*false,\s*follow:\s*false\s*\}/
    );
    assert.match(pageSrc, /<ClientMessages scope="emailPreferences">/);
    assert.match(pageSrc, /<PageShell locale=\{locale\}>/);

    for (const [label, src] of [
      ['email/preferences/page.tsx', pageSrc],
      ['EmailPreferencesCard.tsx', cardSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes or en-dashes`
      );
      assert.doesNotMatch(
        src,
        /(?<![\w/.,-])\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?(?![\w/])|\bout of 10\b|thang 10/i,
        `${label} must keep 5-star ratings only`
      );
      const codeOnly = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.doesNotMatch(
        codeOnly,
        /#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\b/i,
        `${label} must use Tailwind v4 design tokens instead of hardcoded hex colors`
      );
      const classStrings = extractSourceClassStrings(src);
      for (const cls of classStrings) {
        for (const [patternName, re] of LEGACY_BOOTSTRAP_CLASS_PATTERNS) {
          assert.doesNotMatch(
            cls,
            re,
            `${label} must not contain legacy Bootstrap utility (${patternName}) in className="${cls}"`
          );
        }
      }
    }
  });
});
