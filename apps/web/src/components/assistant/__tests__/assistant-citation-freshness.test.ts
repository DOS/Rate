import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  formatCitationFreshnessBadge,
  normalizeAssistantFreshnessLocale,
  parseVerifiedObservedAtIso,
} from '../assistant-citation-freshness';
import AssistantSidebar, {
  extractAssistantCitationMetadata,
  extractAssistantCitedCatalogItems,
  mergeAssistantCitationFreshness,
  parseAssistantHistoryEvents,
  reduceAssistantSseEvent,
  sendAssistantChatMessage,
  type AssistantChatMessage,
} from '../AssistantSidebar';
import {
  RATE_AI_ANON_COOKIE,
  createAssistantQuotaLimiters,
  handleAssistantSendMessage,
  resolveAssistantConfig,
  signAnonVisitorCookie,
  signAssistantSessionToken,
} from '../../../server/rate/assistant-dosclaw';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

type Locale = 'vi' | 'en' | 'cs';
const LOCALES: readonly Locale[] = ['vi', 'en', 'cs'];

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function sharedMessagesFor(locale: Locale): Record<string, unknown> {
  const full =
    locale === 'en' ? enMessages : locale === 'cs' ? csMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'shared'
  ) as unknown as Record<string, unknown>;
}

const FIXED_NOW_MS = Date.parse('2026-12-18T10:00:00.000Z');

describe('assistant citation observed_at freshness helper (DOS/Rate#4272)', () => {
  it('strictly validates ISO-8601 observed_at timestamps and never fabricates missing or invalid dates', () => {
    assert.equal(
      parseVerifiedObservedAtIso('2026-12-18T08:00:00Z'),
      '2026-12-18T08:00:00.000Z'
    );
    assert.equal(
      parseVerifiedObservedAtIso('2026-12-18T15:00:00+07:00'),
      '2026-12-18T08:00:00.000Z'
    );
    assert.equal(
      parseVerifiedObservedAtIso('2026-12-18T03:00:00-0500'),
      '2026-12-18T08:00:00.000Z'
    );
    assert.equal(
      parseVerifiedObservedAtIso('2024-02-29T12:30:45.123Z'),
      '2024-02-29T12:30:45.123Z'
    );

    const invalidInputs: unknown[] = [
      null,
      undefined,
      '',
      '   ',
      'unknown',
      'UNKNOWN',
      'null',
      'n/a',
      'not-a-date',
      '2026-12-18',
      '2026-12-18T08:00:00',
      '2026-02-31T00:00:00Z',
      '2025-02-29T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '1999-12-31T23:59:59Z',
      '2150-01-01T00:00:00Z',
      '2026-12-18T08:00:00Z\u0000',
      '2026-12-18T08:00:00Z\uD800',
      1734508800000,
      {},
      [],
    ];
    for (const bad of invalidInputs) {
      assert.equal(
        parseVerifiedObservedAtIso(bad),
        null,
        `must reject ${String(bad)}`
      );
    }
  });

  it('formats localized freshness badges across vi, en, cs for relative and absolute ages', () => {
    assert.equal(normalizeAssistantFreshnessLocale('vi-VN'), 'vi');
    assert.equal(normalizeAssistantFreshnessLocale('en-GB'), 'en');
    assert.equal(normalizeAssistantFreshnessLocale('cs'), 'cs');
    assert.equal(normalizeAssistantFreshnessLocale(undefined), 'vi');

    // Just now (< 2m) and slight clock skew (+2m and exact +5m boundary ahead)
    for (const iso of [
      '2026-12-18T09:59:10Z',
      '2026-12-18T10:02:00Z',
      '2026-12-18T10:05:00Z',
    ] as const) {
      assert.equal(
        formatCitationFreshnessBadge(iso, 'vi', FIXED_NOW_MS)?.label,
        'Giá kiểm tra vừa xong'
      );
      assert.equal(
        formatCitationFreshnessBadge(iso, 'en', FIXED_NOW_MS)?.label,
        'Price checked just now'
      );
      assert.equal(
        formatCitationFreshnessBadge(iso, 'cs', FIXED_NOW_MS)?.label,
        'Cena ověřena právě teď'
      );
    }

    // Minutes ago (15m)
    assert.equal(
      formatCitationFreshnessBadge('2026-12-18T09:45:00Z', 'vi', FIXED_NOW_MS)
        ?.label,
      'Giá kiểm tra 15 phút trước'
    );
    assert.equal(
      formatCitationFreshnessBadge('2026-12-18T09:45:00Z', 'en', FIXED_NOW_MS)
        ?.label,
      'Price checked 15m ago'
    );
    assert.equal(
      formatCitationFreshnessBadge('2026-12-18T09:45:00Z', 'cs', FIXED_NOW_MS)
        ?.label,
      'Cena ověřena před 15 min'
    );

    // Hours ago (3h)
    assert.equal(
      formatCitationFreshnessBadge('2026-12-18T07:00:00Z', 'vi', FIXED_NOW_MS)
        ?.label,
      'Giá kiểm tra 3 giờ trước'
    );
    assert.equal(
      formatCitationFreshnessBadge('2026-12-18T07:00:00Z', 'en', FIXED_NOW_MS)
        ?.label,
      'Price checked 3h ago'
    );
    assert.equal(
      formatCitationFreshnessBadge('2026-12-18T07:00:00Z', 'cs', FIXED_NOW_MS)
        ?.label,
      'Cena ověřena před 3 h'
    );

    // Days ago (2d)
    assert.equal(
      formatCitationFreshnessBadge('2026-12-16T08:00:00Z', 'vi', FIXED_NOW_MS)
        ?.label,
      'Giá kiểm tra 2 ngày trước'
    );
    assert.equal(
      formatCitationFreshnessBadge('2026-12-16T08:00:00Z', 'en', FIXED_NOW_MS)
        ?.label,
      'Price checked 2d ago'
    );
    assert.equal(
      formatCitationFreshnessBadge('2026-12-16T08:00:00Z', 'cs', FIXED_NOW_MS)
        ?.label,
      'Cena ověřena před 2 d'
    );

    // Older (>= 7d) falls back to localized date; far future (> 5m ahead) returns null (DOS/Rate#4281)
    for (const locale of LOCALES) {
      const older = formatCitationFreshnessBadge(
        '2026-12-01T08:00:00Z',
        locale,
        FIXED_NOW_MS
      );
      assert.ok(older);
      assert.equal(older.iso, '2026-12-01T08:00:00.000Z');
      assert.equal(/[\u2013\u2014]/.test(older.label), false);
      assert.equal(/\/10\b/.test(older.label), false);

      assert.equal(
        formatCitationFreshnessBadge(
          '2026-12-18T10:05:01Z',
          locale,
          FIXED_NOW_MS
        ),
        null,
        `${locale}: observed_at > 5m in the future must return null`
      );
      assert.equal(
        formatCitationFreshnessBadge(
          '2026-12-19T08:00:00Z',
          locale,
          FIXED_NOW_MS
        ),
        null,
        `${locale}: far-future observed_at must return null`
      );
    }

    // Missing / unknown / invalid returns null
    assert.equal(
      formatCitationFreshnessBadge(undefined, 'en', FIXED_NOW_MS),
      null
    );
    assert.equal(
      formatCitationFreshnessBadge('unknown', 'vi', FIXED_NOW_MS),
      null
    );
    assert.equal(
      formatCitationFreshnessBadge('invalid', 'cs', FIXED_NOW_MS),
      null
    );
  });
});

describe('Ask Rate AI citation observed_at extraction, streaming, history, and UI rendering', () => {
  it('extracts structured citation metadata safely and merges freshest valid observed_at', () => {
    const circular: Record<string, unknown> = {
      canonical_citation_url: 'https://rate.vn/smartphones/iphone-16-pro',
      observed_at: '2026-12-18T08:00:00Z',
    };
    circular.self = circular;

    const extracted = extractAssistantCitationMetadata({
      citations: [
        circular,
        {
          canonical_citation_url:
            'https://rate.vn/smartphones/iphone-16-pro?v=512gb',
          price_observed_at: '2026-12-18T09:30:00Z',
        },
        {
          slug: 'galaxy-s25-ultra',
          observed_at: 'unknown',
        },
        {
          slug: 'thinkpad-t14-gen-5',
          best_offer: { observed_at: '2026-12-18T06:00:00Z' },
        },
      ],
      output: JSON.stringify({
        items: [
          {
            canonical_citation_url: 'https://rate.vn/smartphones/iphone-16-pro',
            observed_at: '2026-12-18T09:00:00Z',
          },
        ],
      }),
    });

    const baseItems = extractAssistantCitedCatalogItems(
      [
        '- [iPhone 16 Pro](https://rate.vn/smartphones/iphone-16-pro)',
        '- [iPhone 16 Pro 512GB](https://rate.vn/smartphones/iphone-16-pro?v=512gb)',
        '- [Galaxy S25 Ultra](https://rate.vn/smartphones/galaxy-s25-ultra)',
        '- [ThinkPad T14](https://rate.vn/laptops/thinkpad-t14-gen-5)',
      ].join('\n')
    );

    const merged = mergeAssistantCitationFreshness(baseItems, extracted);
    assert.equal(merged[0]?.observed_at, '2026-12-18T09:00:00.000Z');
    assert.equal(merged[1]?.observed_at, '2026-12-18T09:30:00.000Z');
    assert.equal(
      merged[2]?.observed_at,
      undefined,
      'unknown observed_at must be omitted'
    );
    assert.equal(merged[3]?.observed_at, '2026-12-18T06:00:00.000Z');

    // Variant-specific observed_at must NOT leak onto base product card or sibling variants
    const variantOnlyItems = extractAssistantCitedCatalogItems(
      [
        '- [MacBook Air M3](https://rate.vn/laptops/macbook-air-m3)',
        '- [MacBook Air M3 256GB](https://rate.vn/laptops/macbook-air-m3?v=256gb)',
        '- [MacBook Air M3 512GB](https://rate.vn/laptops/macbook-air-m3?v=512gb)',
      ].join('\n')
    );
    const variantMerged = mergeAssistantCitationFreshness(variantOnlyItems, [
      {
        canonical_citation_url:
          'https://rate.vn/laptops/macbook-air-m3?v=512gb',
        observed_at: '2026-12-18T09:45:00Z',
      },
    ]);
    assert.equal(
      variantMerged[0]?.observed_at,
      undefined,
      'variant timestamp must not leak to base product card'
    );
    assert.equal(
      variantMerged[1]?.observed_at,
      undefined,
      'variant timestamp must not leak to sibling variant card'
    );
    assert.equal(variantMerged[2]?.observed_at, '2026-12-18T09:45:00.000Z');

    // Unscoped base observed_at must NOT leak onto a specific variant card,
    // and explicit variantKey alongside a base URL must preserve variant scope.
    const baseAndExplicitVariantMerged = mergeAssistantCitationFreshness(
      variantOnlyItems,
      [
        {
          canonical_citation_url: 'https://rate.vn/laptops/macbook-air-m3',
          observed_at: '2026-12-18T08:00:00Z',
        },
        {
          canonical_citation_url: 'https://rate.vn/laptops/macbook-air-m3',
          variantKey: '512gb',
          observed_at: '2026-12-18T09:50:00Z',
        },
      ]
    );
    assert.equal(
      baseAndExplicitVariantMerged[0]?.observed_at,
      '2026-12-18T08:00:00.000Z'
    );
    assert.equal(
      baseAndExplicitVariantMerged[1]?.observed_at,
      undefined,
      'unscoped base timestamp must not leak onto 256gb variant card'
    );
    assert.equal(
      baseAndExplicitVariantMerged[2]?.observed_at,
      '2026-12-18T09:50:00.000Z',
      'explicit variantKey alongside base URL must match 512gb variant card'
    );
  });

  it('never promotes unverified inline Markdown prose timestamps into observed_at', () => {
    const md = [
      '- [iPhone 16 Pro](https://rate.vn/smartphones/iphone-16-pro) - 24,990,000 VND (observed_at: 2026-12-18T07:15:00Z)',
      '- [Galaxy S25 Ultra](https://rate.vn/smartphones/galaxy-s25-ultra) - 26,490,000 VND',
      '- [Pixel 9 Pro](https://rate.vn/smartphones/pixel-9-pro) (observed_at: unknown)',
    ].join('\n');

    const cited = extractAssistantCitedCatalogItems(md);
    assert.equal(cited.length, 3);
    assert.equal(Object.hasOwn(cited[0]!, 'observed_at'), false);
    assert.equal(Object.hasOwn(cited[1]!, 'observed_at'), false);
    assert.equal(Object.hasOwn(cited[2]!, 'observed_at'), false);
  });

  it('preserves structured observed_at across history restore, SSE reducer, and JSON sendAssistantChatMessage', async () => {
    const restored = parseAssistantHistoryEvents({
      events: [
        { id: 'u1', type: 'user.message', content: 'Check iPhone 16 Pro' },
        {
          id: 't1',
          type: 'tool.result',
          payload: {
            items: [
              {
                canonical_citation_url:
                  'https://rate.vn/smartphones/iphone-16-pro',
                observed_at: '2026-12-18T08:45:00Z',
              },
            ],
          },
        },
        {
          id: 'a1',
          type: 'agent.message',
          content:
            'Best price on [iPhone 16 Pro](https://rate.vn/smartphones/iphone-16-pro).',
        },
      ],
    });
    assert.equal(restored.length, 2);
    assert.equal(
      restored[1]?.citations?.[0]?.observed_at,
      '2026-12-18T08:45:00.000Z'
    );

    let sseState = reduceAssistantSseEvent(
      { content: '', running: true, errorKind: null },
      {
        event: 'tool.result',
        data: {
          canonical_citation_url: 'https://rate.vn/laptops/thinkpad-t14-gen-5',
          price_observed_at: '2026-12-18T09:10:00Z',
        },
      }
    );
    sseState = reduceAssistantSseEvent(sseState, {
      event: 'agent.message',
      data: {
        content:
          'Checked [ThinkPad T14](https://rate.vn/laptops/thinkpad-t14-gen-5).',
      },
    });
    assert.equal(
      sseState.citations?.[0]?.observed_at,
      '2026-12-18T09:10:00.000Z'
    );

    let capturedMessages: AssistantChatMessage[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/sessions')) {
        return new Response(
          JSON.stringify({ ok: true, data: { sessionId: 'sess_fresh_1234' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          text: 'Verified [iPhone 16 Pro](https://rate.vn/smartphones/iphone-16-pro).',
          citations: [
            {
              canonical_citation_url:
                'https://rate.vn/smartphones/iphone-16-pro',
              observed_at: '2026-12-18T09:20:00Z',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    await sendAssistantChatMessage({
      rawText: 'Check iPhone 16 Pro price',
      freshContext: { pageType: 'home', locale: 'en', pathname: '/en' },
      fetchImpl: fetchMock,
      abortRef: { current: null },
      sessionIdRef: { current: null },
      activeRunIdRef: { current: null },
      callerTierRef: { current: 'guest' },
      persistSessionId: () => {},
      setContext: () => {},
      setNotice: () => {},
      setDraft: () => {},
      setStreaming: () => {},
      setMessages: (updater) => {
        capturedMessages =
          typeof updater === 'function' ? updater(capturedMessages) : updater;
      },
    });

    const assistantMsg = capturedMessages.find((m) => m.role === 'assistant');
    assert.ok(assistantMsg);
    assert.equal(
      assistantMsg.citations?.[0]?.observed_at,
      '2026-12-18T09:20:00.000Z'
    );
  });

  it('ignores raw upstream jsonBody.data on JSON fallback and trusts only top-level jsonBody.citations (DOS/Rate#4281)', async () => {
    const runJsonFallback = async (
      payload: Record<string, unknown>
    ): Promise<AssistantChatMessage | undefined> => {
      let captured: AssistantChatMessage[] = [];
      const fetchMock: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('/sessions')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: { sessionId: 'sess_strict_json_4281' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      await sendAssistantChatMessage({
        rawText: 'Compare iPhone 16 Pro and Galaxy S25 Ultra',
        freshContext: { pageType: 'home', locale: 'en', pathname: '/en' },
        fetchImpl: fetchMock,
        abortRef: { current: null },
        sessionIdRef: { current: null },
        activeRunIdRef: { current: null },
        callerTierRef: { current: 'guest' },
        persistSessionId: () => {},
        setContext: () => {},
        setNotice: () => {},
        setDraft: () => {},
        setStreaming: () => {},
        setMessages: (updater) => {
          captured =
            typeof updater === 'function' ? updater(captured) : updater;
        },
      });
      return captured.find((m) => m.role === 'assistant');
    };

    // Case 1: top-level citations is allowlisted to iPhone 16 Pro, while raw upstream
    // `data` tries to smuggle Galaxy S25 Ultra and a newer timestamp for iPhone 16 Pro.
    const filteredMsg = await runJsonFallback({
      ok: true,
      text: [
        '- [iPhone 16 Pro](https://rate.vn/smartphones/iphone-16-pro)',
        '- [Galaxy S25 Ultra](https://rate.vn/smartphones/galaxy-s25-ultra)',
      ].join('\n'),
      citations: [
        {
          canonical_citation_url: 'https://rate.vn/smartphones/iphone-16-pro',
          observed_at: '2026-12-18T09:10:00Z',
        },
      ],
      data: {
        citations: [
          {
            canonical_citation_url: 'https://rate.vn/smartphones/iphone-16-pro',
            observed_at: '2026-12-18T09:55:00Z',
          },
          {
            canonical_citation_url:
              'https://rate.vn/smartphones/galaxy-s25-ultra',
            observed_at: '2026-12-18T09:50:00Z',
          },
        ],
        items: [
          {
            slug: 'galaxy-s25-ultra',
            observed_at: '2026-12-18T09:52:00Z',
          },
        ],
      },
    });
    assert.ok(filteredMsg);
    assert.equal(filteredMsg.citations?.length, 1);
    assert.equal(filteredMsg.citations?.[0]?.slug, 'iphone-16-pro');
    assert.equal(
      filteredMsg.citations?.[0]?.observed_at,
      '2026-12-18T09:10:00.000Z',
      'must not overwrite sanitized citation timestamp from raw jsonBody.data'
    );

    // Case 2: server stripped all citations (omitting top-level `citations`),
    // while raw upstream `data` still carries unverified timestamps.
    const omittedMsg = await runJsonFallback({
      ok: true,
      text: 'Checked [Galaxy S25 Ultra](https://rate.vn/smartphones/galaxy-s25-ultra).',
      data: {
        citations: [
          {
            canonical_citation_url:
              'https://rate.vn/smartphones/galaxy-s25-ultra',
            observed_at: '2026-12-18T09:50:00Z',
          },
        ],
      },
    });
    assert.ok(omittedMsg);
    assert.equal(
      omittedMsg.citations,
      undefined,
      'must not leak citations from raw jsonBody.data when top-level citations is absent'
    );
  });

  it('renders <time dateTime> freshness badges on valid citations and omits cleanly when missing or unknown across vi, en, cs', () => {
    const initialMessages: AssistantChatMessage[] = [
      {
        id: 'u-1',
        role: 'user',
        content: 'Compare iPhone 16 Pro and Galaxy S25 Ultra',
      },
      {
        id: 'a-1',
        role: 'assistant',
        content: [
          '- [iPhone 16 Pro](https://rate.vn/smartphones/iphone-16-pro)',
          '- [Galaxy S25 Ultra](https://rate.vn/smartphones/galaxy-s25-ultra)',
          '- [ThinkPad T14](https://rate.vn/laptops/thinkpad-t14-gen-5)',
          '- [MacBook Air M3](https://rate.vn/laptops/macbook-air-m3)',
          '- [Pixel 9 Pro](https://rate.vn/smartphones/pixel-9-pro) (2026-12-18T09:55:00Z)',
        ].join('\n'),
        citations: [
          {
            canonical_citation_url: 'https://rate.vn/smartphones/iphone-16-pro',
            observed_at: '2026-12-18T09:30:00Z',
          },
          {
            canonical_citation_url:
              'https://rate.vn/smartphones/galaxy-s25-ultra',
            observed_at: 'unknown',
          },
          {
            canonical_citation_url:
              'https://rate.vn/laptops/thinkpad-t14-gen-5',
            observed_at: '2026-12-18T08:00:00Z',
          },
          {
            canonical_citation_url: 'https://rate.vn/laptops/macbook-air-m3',
            observed_at: '2026-12-18T10:15:00Z',
          },
        ],
      },
    ];

    for (const locale of LOCALES) {
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: sharedMessagesFor(locale),
          },
          React.createElement(AssistantSidebar, {
            onClose: () => {},
            initialMessages,
            nowMs: FIXED_NOW_MS,
          })
        )
      );

      const badges =
        html.match(/data-testid="assistant-citation-freshness"/g) ?? [];
      assert.equal(
        badges.length,
        2,
        `${locale}: must render freshness badge only for the 2 citations with verified structured observed_at (omit unknown and unverified prose timestamps)`
      );
      assert.ok(
        html.includes('dateTime="2026-12-18T09:30:00.000Z"'),
        `${locale}: must emit valid <time dateTime> for structured citation`
      );
      assert.ok(
        html.includes('dateTime="2026-12-18T08:00:00.000Z"'),
        `${locale}: must emit valid <time dateTime> for second structured citation`
      );
      assert.equal(
        html.includes('dateTime="2026-12-18T09:55:00.000Z"'),
        false,
        `${locale}: must NOT promote unverified Markdown prose ISO timestamp to badge`
      );
      assert.equal(
        html.includes('dateTime="2026-12-18T10:15:00.000Z"'),
        false,
        `${locale}: must NOT render freshness badge for observed_at > 5m in the future`
      );
      if (locale === 'vi') {
        assert.ok(html.includes('Giá kiểm tra 30 phút trước'));
        assert.ok(html.includes('Giá kiểm tra 2 giờ trước'));
      } else if (locale === 'en') {
        assert.ok(html.includes('Price checked 30m ago'));
        assert.ok(html.includes('Price checked 2h ago'));
      } else {
        assert.ok(html.includes('Cena ověřena před 30 min'));
        assert.ok(html.includes('Cena ověřena před 2 h'));
      }
      assert.equal(/[\u2013\u2014]/.test(html), false);
    }
  });

  it('forwards valid observed_at citations and strips unknown/invalid ones in handleAssistantSendMessage JSON fallback', async () => {
    const env: Readonly<Record<string, string>> = {
      DOSCLAW_AGENT_ID: 'agent_test',
      DOSCLAW_AGENT_API_KEY: 'secret_agent_key',
      DOSCLAW_API_BASE_URL: 'https://api.dos.ai',
      RATE_ASSISTANT_HMAC_SECRET: 'hmac_test_secret_1234567890_freshness',
    };
    const config = resolveAssistantConfig(env);
    assert.ok(config, 'assistant config must resolve');
    const sessionId = 'ses_01JRateCitationFreshness01';
    const anonId = '55555555555555555555555555555555';
    const cookie = `${RATE_AI_ANON_COOKIE}=${signAnonVisitorCookie(anonId, config.hmacKey)}`;
    const sessionToken = signAssistantSessionToken(
      sessionId,
      `anon:${anonId}`,
      config.hmacKey
    );

    const request = new NextRequest(
      'https://rate.vn/api/v1/rate/assistant/messages',
      {
        method: 'POST',
        headers: {
          Origin: 'https://rate.vn',
          'Content-Type': 'application/json',
          Cookie: cookie,
        },
        body: JSON.stringify({
          sessionId,
          sessionToken,
          message: 'Check iPhone 16 Pro price',
        }),
      }
    );

    const upstreamFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          text: 'Verified [iPhone 16 Pro](https://rate.vn/smartphones/iphone-16-pro).',
          citations: [
            {
              canonical_citation_url:
                'https://rate.vn/smartphones/iphone-16-pro',
              observed_at: '2026-12-18T09:15:00Z',
            },
            {
              canonical_citation_url:
                'https://rate.vn/smartphones/galaxy-s25-ultra',
              observed_at: 'unknown',
            },
            {
              canonical_citation_url: 'https://evil.example/phish',
              href: `https://rate.vn/laptops/${'a'.repeat(600)}`,
              url: '/\\evil.example/bypass',
              slug: '../bad-slug',
              observed_at: '2026-02-30T09:15:00Z',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const res = await handleAssistantSendMessage(request, {
      env,
      limiters: createAssistantQuotaLimiters(),
      resolveAuthenticatedUserId: async () => null,
      sleep: async () => {},
      fetchImpl: upstreamFetch,
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      citations?: Array<Record<string, unknown>>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.citations?.length, 2);
    assert.equal(body.citations?.[0]?.observed_at, '2026-12-18T09:15:00.000Z');
    assert.equal(
      Object.hasOwn(body.citations![1]!, 'observed_at'),
      false,
      'unknown observed_at must not be forwarded'
    );
  });

  it('keeps zero new CSS modules and zero em/en-dashes in assistant freshness helper', () => {
    const helperSrc = readFileSync(
      join(webSrcDir, 'components/assistant/assistant-citation-freshness.ts'),
      'utf8'
    );
    assert.equal(/\.module\.css/.test(helperSrc), false);
    assert.equal(/[\u2013\u2014]/.test(helperSrc), false);
    assert.equal(/\/10\b/.test(helperSrc), false);
  });
});
