import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { formatNumber } from '../../../lib/locale-format';
import type { ProductSocialSummary } from '../../../lib/social-signals';
import {
  mapSocialLinkSubmitResult,
  resolveSocialLinkSubmitResponse,
  type SocialLinkFeedbackKey,
  type SocialLinkResponseLike,
} from '../SocialLinkSubmitPanel';

type Locale = 'vi' | 'en' | 'cs';

const webSrcDir = fileURLToPath(new URL('../../../', import.meta.url));
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /\p{Cc}/u;

function messagesForLocale(locale: Locale) {
  return locale === 'en'
    ? enMessages
    : locale === 'cs'
      ? csMessages
      : viMessages;
}

function makeMockResponse(opts: {
  ok: boolean;
  status: number;
  contentType?: string | null;
  jsonValue?: unknown;
  jsonThrows?: boolean;
  hasBody?: boolean;
}): {
  response: SocialLinkResponseLike;
  getCancelCalls: () => number;
  getJsonCalls: () => number;
} {
  let cancelCalls = 0;
  let jsonCalls = 0;
  const response: SocialLinkResponseLike = {
    ok: opts.ok,
    status: opts.status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type'
          ? (opts.contentType ?? null)
          : null,
    },
    body:
      opts.hasBody === false
        ? null
        : {
            cancel: () => {
              cancelCalls += 1;
              return Promise.resolve();
            },
          },
    json: async () => {
      jsonCalls += 1;
      if (opts.jsonThrows) {
        throw new SyntaxError('Unexpected token < in JSON');
      }
      return opts.jsonValue;
    },
  };
  return {
    response,
    getCancelCalls: () => cancelCalls,
    getJsonCalls: () => jsonCalls,
  };
}

describe('SocialSignalsCard & SocialLinkSubmitPanel static and locale guards', () => {
  test('SocialSignalsCard source enforces StarRating, safeExternalHttpUrl, ContentText, formatNumber and zero raw star formatting', () => {
    const src = readFileSync(
      join(webSrcDir, 'components/reviews/SocialSignalsCard.tsx'),
      'utf8'
    );
    assert.match(
      src,
      /import StarRating from '@\/components\/elementary\/StarRating'/
    );
    assert.match(
      src,
      /import ContentText from '@\/components\/elementary\/ContentText'/
    );
    assert.match(src, /import \{ safeExternalHttpUrl \} from '@\/lib\/seo'/);
    assert.match(src, /import \{ formatNumber \} from '@\/lib\/locale-format'/);
    assert.equal(/\.toFixed\s*\(/.test(src), false, 'Must not call .toFixed()');
    assert.equal(
      /\/\s*5(?:\.0)?\b/.test(src),
      false,
      'Must not render /5 or / 5.0'
    );
    assert.equal(/★/.test(src), false, 'Must not render raw star glyph');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      'Must contain zero em-dashes or en-dashes'
    );
  });

  test('SocialLinkSubmitPanel source uses cancelUnreadResponseBody and maps all 403 eligibility codes', () => {
    const src = readFileSync(
      join(webSrcDir, 'components/reviews/SocialLinkSubmitPanel.tsx'),
      'utf8'
    );
    assert.match(src, /cancelUnreadResponseBody/);
    assert.match(src, /ACCOUNT_ANONYMOUS/);
    assert.match(src, /ACCOUNT_UNCONFIRMED/);
    assert.match(src, /ACCOUNT_TOO_NEW/);
    assert.match(
      src,
      /<IntentLink\s+href=\{`\/login\?callbackUrl=\$\{encodeURIComponent\(/
    );
    assert.match(src, /id=\{`social-link-input-\$\{masterProductId\}`\}/);
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      'Must contain zero em-dashes or en-dashes'
    );
    assert.equal(
      /(?:from\s+['"](?:@\/lib\/(?:rate-domain(?:-core)?|deal-radar)|zod|lucide-react))/.test(
        src
      ),
      false,
      'SocialLinkSubmitPanel must not import banned client monoliths'
    );
  });

  test('socialSignals locale catalogs stay in parity across vi/en/cs and expose eligibility keys to productDetail client messages', () => {
    const viKeys = Object.keys(viMessages.socialSignals).sort();
    const enKeys = Object.keys(enMessages.socialSignals).sort();
    const csKeys = Object.keys(csMessages.socialSignals).sort();
    assert.deepEqual(enKeys, viKeys);
    assert.deepEqual(csKeys, viKeys);

    const requiredSubmitKeys: readonly SocialLinkFeedbackKey[] = [
      'submitAccountAnonymous',
      'submitAccountUnconfirmed',
      'submitAccountTooNew',
      'submitAccountIneligible',
      'submitAuthRequired',
      'submitDuplicate',
      'submitRateLimited',
      'submitInvalidUrl',
      'submitSuccess',
      'submitNetworkError',
    ];

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const full = messagesForLocale(locale);
      const section = full.socialSignals as Record<string, string>;
      for (const [key, value] of Object.entries(section)) {
        assert.equal(typeof value, 'string', `${locale}.socialSignals.${key}`);
        assert.ok(
          value.trim().length > 0,
          `${locale}.socialSignals.${key} non-empty`
        );
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(value),
          false,
          `${locale}.socialSignals.${key} must not contain em/en-dashes`
        );
        assert.equal(
          /\/\s*10(?![\d])/.test(value),
          false,
          `${locale}.socialSignals.${key} must not contain /10`
        );
      }

      const clientPicked = pickClientMessages(
        full as unknown as Record<string, unknown>,
        'productDetail'
      );
      const clientSocial = clientPicked.socialSignals as Record<string, string>;
      for (const key of requiredSubmitKeys) {
        assert.equal(
          clientSocial[key],
          section[key],
          `${locale}: client productDetail messages must include socialSignals.${key}`
        );
      }
      const serverOnlyKeys = Object.keys(section).filter(
        (key) =>
          !key.startsWith('submit') && key !== 'cancel' && key !== 'signInCta'
      );
      assert.ok(serverOnlyKeys.length >= 15);
      for (const key of serverOnlyKeys) {
        assert.equal(
          clientSocial[key],
          undefined,
          `${locale}: server-only key socialSignals.${key} must stay off client bundle`
        );
      }
    }

    for (const [key, csValue] of Object.entries(csMessages.socialSignals)) {
      const enValue = (enMessages.socialSignals as Record<string, string>)[key];
      assert.notEqual(
        csValue,
        enValue,
        `cs.socialSignals.${key} must be localized in Czech and not copy English`
      );
    }
  });
});

describe('SocialSignalsCard SSR rendering across vi/en/cs', () => {
  test('renders 5-star StarRating, locale-aware decimals and counts, localized criteria/warnings, ContentText, and strips hostile URLs and control chars', async () => {
    let activeLocale: Locale = 'vi';
    const moduleWithInternals = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = moduleWithInternals._load;
    moduleWithInternals._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'next-intl/server') {
        return {
          getLocale: async () => activeLocale,
          getTranslations: async (
            opts?: string | { locale?: string; namespace?: string }
          ) => {
            const namespace = typeof opts === 'string' ? opts : opts?.namespace;
            const loc =
              (typeof opts === 'object'
                ? (opts?.locale as Locale | undefined)
                : undefined) ?? activeLocale;
            return createTranslator({
              locale: loc,
              messages: messagesForLocale(loc) as unknown as Record<
                string,
                unknown
              >,
              namespace,
            });
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const { default: SocialSignalsCard } =
        await import('../SocialSignalsCard');

      const criteriaWithProto = Object.assign(Object.create(null), {
        battery: 4.4,
        Battery: 3.1,
        screen: 4.0,
        display: 4.8,
        'build_quality\u0000\uD800': 4.1,
        'build-quality': 2.2,
        'custom_feel\u001b\uDC00': 3.6,
        constructor: 5.0,
        prototype: 5.0,
        ['__proto__']: 5.0,
        out_of_range: 9.5,
      }) as Record<string, number>;

      const summary: ProductSocialSummary = {
        master_product_id: '11111111-1111-4111-8111-111111111111',
        social_review_count: 1234,
        social_rating_weighted: 4.25,
        social_weight_total: 12.5,
        source_breakdown: { youtube: 1000, voz: 234 },
        criteria_averages: criteriaWithProto,
        recurring_warnings: [
          { tag: 'overheating\u0000\uD800', count: 1050 },
          { tag: 'custom_alert\u0007\uDC00', count: 4 },
          { tag: '\u0000\uD800   ', count: 5 },
          { tag: 'battery_drain', count: 0 },
        ],
        top_highlights: [
          {
            source_platform: 'youtube',
            source_kind: 'video_comment',
            sentiment: 'pro',
            ai_rating_5: 4.2,
            ai_summary: 'Pin trâu\u0000\uD800\nMàn hình\tđẹp ổn định 😀',
            canonical_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
          {
            source_platform: 'reddit',
            source_kind: 'social_post',
            sentiment: 'con',
            ai_rating_5: 2.3,
            ai_summary: 'Hostile javascript URL should not render anchor',
            canonical_url: 'javascript:alert(1)',
          },
          {
            source_platform: 'voz',
            source_kind: 'social_post',
            sentiment: 'warning',
            ai_rating_5: 2.5,
            ai_summary: 'Private loopback URL must not render anchor',
            canonical_url: 'http://127.0.0.1:8080/internal',
          },
          {
            source_platform: 'tinhte',
            source_kind: 'social_post',
            sentiment: 'warning',
            ai_rating_5: 3.1,
            ai_summary: 'Credentialed URL must not render anchor',
            canonical_url: 'https://user:pass@tinhte.vn/thread/1',
          },
          {
            source_platform: 'other',
            source_kind: 'social_post',
            sentiment: 'neutral',
            ai_rating_5: 3.4,
            ai_summary: 'Surrogate URL must not render anchor',
            canonical_url: 'https://example.com/\uD800',
          },
        ],
      };

      const Provider = NextIntlClientProvider as React.ComponentType<{
        locale: string;
        messages: Record<string, unknown>;
        timeZone: string;
        children?: React.ReactNode;
      }>;

      const expectedByLocale: Record<
        Locale,
        {
          overallDecimal: string;
          batteryDecimal: string;
          highlightDecimal: string;
          batteryLabel: string;
          displayLabel: string;
          buildQualityLabel: string;
          overheatingLabel: string;
          expectViContentLang: boolean;
        }
      > = {
        vi: {
          overallDecimal: '4,3',
          batteryDecimal: '4,4',
          highlightDecimal: '4,2',
          batteryLabel: 'Pin và sạc',
          displayLabel: 'Màn hình',
          buildQualityLabel: 'Chất lượng xây dựng',
          overheatingLabel: 'Quá nhiệt',
          expectViContentLang: false,
        },
        en: {
          overallDecimal: '4.3',
          batteryDecimal: '4.4',
          highlightDecimal: '4.2',
          batteryLabel: 'Battery and charging',
          displayLabel: 'Display',
          buildQualityLabel: 'Build quality',
          overheatingLabel: 'Overheating',
          expectViContentLang: true,
        },
        cs: {
          overallDecimal: '4,3',
          batteryDecimal: '4,4',
          highlightDecimal: '4,2',
          batteryLabel: 'Baterie a nabíjení',
          displayLabel: 'Displej',
          buildQualityLabel: 'Kvalita stavby',
          overheatingLabel: 'Přehřívání',
          expectViContentLang: true,
        },
      };

      for (const locale of ['vi', 'en', 'cs'] as const) {
        activeLocale = locale;
        const exp = expectedByLocale[locale];
        const fullMessages = messagesForLocale(locale) as unknown as Record<
          string,
          unknown
        >;
        const element = await SocialSignalsCard({
          masterProductId: '11111111-1111-4111-8111-111111111111',
          summary,
        });
        const html = renderToStaticMarkup(
          React.createElement(
            Provider,
            { locale, messages: fullMessages, timeZone: 'Asia/Ho_Chi_Minh' },
            element
          )
        );

        assert.ok(
          html.includes('data-testid="social-signals-card"'),
          `${locale}: renders card root`
        );
        assert.ok(
          html.includes('data-testid="social-signals-overall-rating"'),
          `${locale}: renders overall StarRating`
        );
        assert.ok(
          html.includes(`>${exp.overallDecimal}<`),
          `${locale}: overall StarRating prints locale decimal ${exp.overallDecimal}`
        );
        assert.ok(
          html.includes(`>${exp.batteryDecimal}<`),
          `${locale}: criterion StarRating prints locale decimal ${exp.batteryDecimal}`
        );
        assert.ok(
          html.includes(`>${exp.highlightDecimal}<`),
          `${locale}: highlight StarRating prints locale decimal ${exp.highlightDecimal}`
        );

        // Zero raw star strings or /5 /10 denominators.
        assert.equal(html.includes('/ 5.0'), false, `${locale}: zero / 5.0`);
        assert.equal(html.includes('/5'), false, `${locale}: zero /5`);
        assert.equal(html.includes('/10'), false, `${locale}: zero /10`);
        assert.equal(
          html.includes('★'),
          false,
          `${locale}: zero raw star glyph`
        );

        // Locale-formatted numbers.
        assert.ok(
          html.includes(formatNumber(1234, locale)),
          `${locale}: source count formatted with formatNumber`
        );
        assert.ok(
          html.includes(
            `${exp.overheatingLabel} (${formatNumber(1050, locale)})`
          ),
          `${locale}: warning tag localized and count formatted`
        );
        assert.ok(
          html.includes(`custom alert (${formatNumber(4, locale)})`),
          `${locale}: unknown warning tag sanitized cleanly`
        );
        assert.equal(
          html.includes('battery drain'),
          false,
          `${locale}: zero-count warning omitted`
        );

        // Localized criterion labels and prototype key rejection.
        assert.ok(
          html.includes(exp.batteryLabel),
          `${locale}: battery criterion localized`
        );
        assert.ok(
          html.includes(exp.displayLabel),
          `${locale}: legacy screen alias localized as display`
        );
        assert.ok(
          html.includes(exp.buildQualityLabel),
          `${locale}: sanitized build_quality criterion localized`
        );
        assert.ok(
          html.includes('custom feel'),
          `${locale}: unknown criterion key sanitized cleanly`
        );
        assert.equal(
          html.includes('constructor'),
          false,
          `${locale}: unsafe constructor key dropped`
        );
        assert.equal(
          html.includes('data-testid="social-criterion-proto"'),
          false,
          `${locale}: own __proto__ key dropped without normalizing to proto`
        );
        assert.equal(
          (html.match(/data-testid="social-criterion-display"/g) ?? []).length,
          1,
          `${locale}: legacy screen and canonical display deduplicate to one display pill`
        );
        assert.ok(
          html.includes(locale === 'en' ? '4.8' : '4,8'),
          `${locale}: canonical display score (4.8) takes precedence over legacy screen (4.0)`
        );
        assert.equal(
          html.includes('out of range'),
          false,
          `${locale}: out-of-range criterion score dropped`
        );

        // External URL safety: exactly one safe anchor href, zero unsafe hrefs.
        const anchorHrefMatches = [
          ...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g),
        ].map((m) => m[1]);
        assert.deepEqual(
          anchorHrefMatches,
          ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
          `${locale}: only valid external HTTPS highlight URL renders as <a>`
        );
        assert.equal(html.includes('javascript:'), false);
        assert.equal(html.includes('127.0.0.1'), false);
        assert.equal(html.includes('user:pass'), false);

        // ContentText marks Vietnamese summary with lang="vi" on non-vi pages,
        // keeps newlines/tabs space-separated, and preserves valid emoji.
        assert.ok(
          html.includes('Pin trâu Màn hình đẹp ổn định 😀'),
          `${locale}: strips control chars/lone surrogates, keeps word spacing across newlines/tabs, and keeps valid emoji`
        );
        assert.equal(
          html.includes(
            '<span lang="vi">Pin trâu Màn hình đẹp ổn định 😀</span>'
          ),
          exp.expectViContentLang,
          `${locale}: ContentText lang="vi" attribute matches locale`
        );

        // Colliding normalized criterion keys deduplicate cleanly (first wins).
        assert.equal(
          (html.match(/data-testid="social-criterion-battery"/g) ?? []).length,
          1,
          `${locale}: duplicate colliding criterion keys are deduplicated`
        );
        assert.equal(
          (html.match(/data-testid="social-criterion-build_quality"/g) ?? [])
            .length,
          1,
          `${locale}: hyphen/underscore colliding criterion keys are deduplicated`
        );

        // Malformed array criteria_averages and out-of-range (>5) overall score do not render bogus values.
        const malformedElement = await SocialSignalsCard({
          masterProductId: '11111111-1111-4111-8111-111111111111',
          summary: {
            ...summary,
            social_rating_weighted: 8.6,
            criteria_averages: [4.5] as unknown as Record<string, number>,
            recurring_warnings: [],
            top_highlights: [],
          },
        });
        const malformedHtml = renderToStaticMarkup(
          React.createElement(
            Provider,
            { locale, messages: fullMessages, timeZone: 'Asia/Ho_Chi_Minh' },
            malformedElement
          )
        );
        assert.equal(
          malformedHtml.includes('data-testid="social-criteria-averages"'),
          false,
          `${locale}: array criteria_averages must not render bogus numeric pills`
        );
        assert.ok(
          malformedHtml.includes('is-empty'),
          `${locale}: out-of-range overall rating (>5) renders empty StarRating state`
        );

        // Clean output: zero control chars or lone surrogates anywhere in SSR HTML.
        assert.equal(
          CONTROL_CHAR_RE.test(html),
          false,
          `${locale}: zero control characters in SSR HTML`
        );
        assert.equal(
          LONE_SURROGATE_RE.test(html),
          false,
          `${locale}: zero lone surrogates in SSR HTML`
        );

        // Legacy screen-only summary still renders localized display label.
        const screenOnlyElement = await SocialSignalsCard({
          masterProductId: '11111111-1111-4111-8111-111111111111',
          summary: {
            ...summary,
            criteria_averages: { screen: 4.6 },
            recurring_warnings: [],
            top_highlights: [],
          },
        });
        const screenOnlyHtml = renderToStaticMarkup(
          React.createElement(
            Provider,
            { locale, messages: fullMessages, timeZone: 'Asia/Ho_Chi_Minh' },
            screenOnlyElement
          )
        );
        assert.ok(
          screenOnlyHtml.includes(exp.displayLabel) &&
            screenOnlyHtml.includes('data-testid="social-criterion-display"'),
          `${locale}: legacy screen-only criterion renders localized display label`
        );

        // Empty state rendering (summary: null).
        const emptyElement = await SocialSignalsCard({
          masterProductId: '11111111-1111-4111-8111-111111111111',
          summary: null,
        });
        const emptyHtml = renderToStaticMarkup(
          React.createElement(
            Provider,
            { locale, messages: fullMessages, timeZone: 'Asia/Ho_Chi_Minh' },
            emptyElement
          )
        );
        assert.ok(
          emptyHtml.includes(
            messagesForLocale(locale).socialSignals.emptyState
          ),
          `${locale}: null summary renders localized emptyState`
        );
      }
    } finally {
      moduleWithInternals._load = origLoad;
    }
  });
});

describe('SocialLinkSubmitPanel eligibility error mapping and response body cleanup', () => {
  test('maps 403 eligibility codes to distinct localized messages instead of Invalid URL', async () => {
    const cases: ReadonlyArray<{
      code: string;
      expectedKind: 'auth' | 'error';
      expectedKey: SocialLinkFeedbackKey;
    }> = [
      {
        code: 'ACCOUNT_ANONYMOUS',
        expectedKind: 'auth',
        expectedKey: 'submitAccountAnonymous',
      },
      {
        code: 'ACCOUNT_UNCONFIRMED',
        expectedKind: 'error',
        expectedKey: 'submitAccountUnconfirmed',
      },
      {
        code: 'ACCOUNT_TOO_NEW',
        expectedKind: 'error',
        expectedKey: 'submitAccountTooNew',
      },
      {
        code: 'ACCOUNT_INELIGIBLE',
        expectedKind: 'error',
        expectedKey: 'submitAccountIneligible',
      },
      {
        code: 'FORBIDDEN_ORIGIN',
        expectedKind: 'error',
        expectedKey: 'submitNetworkError',
      },
    ];

    for (const item of cases) {
      const mock = makeMockResponse({
        ok: false,
        status: 403,
        contentType: 'application/json; charset=utf-8',
        jsonValue: { ok: false, code: item.code },
      });
      const outcome = await resolveSocialLinkSubmitResponse(mock.response);
      assert.deepEqual(outcome, {
        kind: item.expectedKind,
        messageKey: item.expectedKey,
      });
      assert.equal(mock.getJsonCalls(), 1);
      assert.equal(mock.getCancelCalls(), 0);

      for (const locale of ['vi', 'en', 'cs'] as const) {
        const msg = messagesForLocale(locale).socialSignals[item.expectedKey];
        assert.ok(msg && msg.length > 10, `${locale}: ${item.expectedKey}`);
        assert.notEqual(
          msg,
          messagesForLocale(locale).socialSignals.submitInvalidUrl,
          `${locale}: ${item.code} must not reuse submitInvalidUrl copy`
        );
      }
    }
  });

  test('cancels unread response bodies for 401, 429, non-JSON error pages, and malformed JSON', async () => {
    const unauth = makeMockResponse({
      ok: false,
      status: 401,
      contentType: 'application/json',
      jsonValue: { ok: false, code: 'AUTH_REQUIRED' },
    });
    assert.deepEqual(await resolveSocialLinkSubmitResponse(unauth.response), {
      kind: 'auth',
      messageKey: 'submitAuthRequired',
    });
    assert.equal(unauth.getJsonCalls(), 0);
    assert.equal(unauth.getCancelCalls(), 1);

    const limited = makeMockResponse({
      ok: false,
      status: 429,
      contentType: 'application/json',
      jsonValue: { ok: false, code: 'RATE_LIMITED' },
    });
    assert.deepEqual(await resolveSocialLinkSubmitResponse(limited.response), {
      kind: 'error',
      messageKey: 'submitRateLimited',
    });
    assert.equal(limited.getJsonCalls(), 0);
    assert.equal(limited.getCancelCalls(), 1);

    const html502 = makeMockResponse({
      ok: false,
      status: 502,
      contentType: 'text/html; charset=utf-8',
    });
    assert.deepEqual(await resolveSocialLinkSubmitResponse(html502.response), {
      kind: 'error',
      messageKey: 'submitNetworkError',
    });
    assert.equal(html502.getJsonCalls(), 0);
    assert.equal(html502.getCancelCalls(), 1);

    const text403 = makeMockResponse({
      ok: false,
      status: 403,
      contentType: 'text/plain',
    });
    assert.deepEqual(await resolveSocialLinkSubmitResponse(text403.response), {
      kind: 'error',
      messageKey: 'submitNetworkError',
    });
    assert.equal(text403.getJsonCalls(), 0);
    assert.equal(text403.getCancelCalls(), 1);

    const malformedJson500 = makeMockResponse({
      ok: false,
      status: 500,
      contentType: 'application/json',
      jsonThrows: true,
    });
    assert.deepEqual(
      await resolveSocialLinkSubmitResponse(malformedJson500.response),
      {
        kind: 'error',
        messageKey: 'submitNetworkError',
      }
    );
    assert.equal(malformedJson500.getJsonCalls(), 1);
    assert.equal(malformedJson500.getCancelCalls(), 1);
  });

  test('maps 400 invalid URL, 409 duplicate, and 201 success accurately', async () => {
    const dup = makeMockResponse({
      ok: false,
      status: 409,
      contentType: 'application/json',
      jsonValue: { ok: false, code: 'DUPLICATE_LINK' },
    });
    assert.deepEqual(await resolveSocialLinkSubmitResponse(dup.response), {
      kind: 'error',
      messageKey: 'submitDuplicate',
    });

    const invalid = makeMockResponse({
      ok: false,
      status: 400,
      contentType: 'application/json',
      jsonValue: { ok: false, code: 'INVALID_URL' },
    });
    assert.deepEqual(await resolveSocialLinkSubmitResponse(invalid.response), {
      kind: 'error',
      messageKey: 'submitInvalidUrl',
    });

    const created = makeMockResponse({
      ok: true,
      status: 201,
      contentType: 'application/json',
      jsonValue: { ok: true, data: { submission: { id: 'sub-1' } } },
    });
    assert.deepEqual(await resolveSocialLinkSubmitResponse(created.response), {
      kind: 'success',
      messageKey: 'submitSuccess',
    });

    assert.deepEqual(mapSocialLinkSubmitResult(200, true, null), {
      kind: 'error',
      messageKey: 'submitNetworkError',
    });
  });
});
