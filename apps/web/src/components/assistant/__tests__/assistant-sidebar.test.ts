import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
} from '../../../lib/client-guards';
import {
  extractAssistantPageContext,
  getAssistantContextLabel,
  getAssistantQuickPrompts,
} from '../assistant-context';
import {
  AssistantMarkdown,
  sanitizeAssistantLinkUrl,
} from '../assistant-markdown';
import LazyAssistantHost, {
  ASSISTANT_DESKTOP_WIDTH_PX,
  ASSISTANT_SIDEBAR_ID,
  ASSISTANT_WIDTH_CSS_VAR,
  AssistantTrigger,
  closeAssistant,
  getAssistantOpenSnapshot,
  getAssistantServerSnapshot,
  isAssistantShortcutEvent,
  isRateAssistantEnabled,
  openAssistant,
  resetAssistantStoreForTests,
  subscribeAssistantOpen,
  toggleAssistant,
} from '../LazyAssistantHost';
import AssistantSidebar, {
  ASSISTANT_OPEN_DATA_ATTR,
  abortAssistantStreamAndInterrupt,
  applyAssistantViewportOffset,
  classifyAssistantHttpError,
  extractAssistantCallerTier,
  extractAssistantSessionId,
  parseAssistantHistoryEvents,
  parseAssistantSseChunk,
  reduceAssistantSseEvent,
  sendAssistantChatMessage,
  type AssistantChatMessage,
  type AssistantNoticeKind,
} from '../AssistantSidebar';

const testDir = dirname(fileURLToPath(import.meta.url));
const assistantDir = join(testDir, '..');
const webSrcDir = join(assistantDir, '..', '..');

const LOCALES = ['vi', 'en', 'cs'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-assistant-sidebar',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

function renderWithIntl(
  locale: (typeof LOCALES)[number],
  element: React.ReactElement
): string {
  const messages = pickClientMessages(
    messagesForLocale(locale) as unknown as Record<string, unknown>,
    'shared'
  );
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        element
      )
    )
  );
}

function withAssistantEnv(value: string | undefined, fn: () => void): void {
  const prev = process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
  if (value === undefined) {
    delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
  } else {
    process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = value;
  }
  try {
    fn();
  } finally {
    if (prev === undefined) {
      delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
    } else {
      process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = prev;
    }
    resetAssistantStoreForTests();
  }
}

function testFeatureFlagAndLazyBoundary(): void {
  withAssistantEnv(undefined, () => {
    assert.equal(isRateAssistantEnabled(), false);
    assert.equal(
      renderWithIntl('vi', React.createElement(AssistantTrigger)),
      ''
    );
    assert.equal(
      renderWithIntl('vi', React.createElement(LazyAssistantHost)),
      ''
    );
    openAssistant();
    assert.equal(getAssistantOpenSnapshot(), false);
  });

  withAssistantEnv('false', () => {
    assert.equal(isRateAssistantEnabled(), false);
    assert.equal(
      renderWithIntl('en', React.createElement(AssistantTrigger)),
      ''
    );
  });

  withAssistantEnv('true', () => {
    assert.equal(isRateAssistantEnabled(), true);
    assert.equal(getAssistantServerSnapshot(), false);

    // Always closed on SSR and initial paint (0.000 CLS).
    const hostHtml = renderWithIntl(
      'vi',
      React.createElement(LazyAssistantHost)
    );
    assert.equal(hostHtml, '');

    const triggerHtml = renderWithIntl(
      'vi',
      React.createElement(AssistantTrigger)
    );
    assert.match(triggerHtml, /data-testid="assistant-trigger-btn"/);
    assert.match(
      triggerHtml,
      new RegExp(`aria-controls="${ASSISTANT_SIDEBAR_ID}"`)
    );
    assert.match(triggerHtml, /aria-expanded="false"/);
    assert.match(triggerHtml, /aria-hidden="true"/);

    const compactHtml = renderWithIntl(
      'en',
      React.createElement(AssistantTrigger, { compact: true })
    );
    assert.match(compactHtml, /data-testid="assistant-trigger-btn"/);
    assert.doesNotMatch(compactHtml, /Ask Rate AI/);

    // Store subscribe/open/toggle/close lifecycle.
    let calls = 0;
    const unsub = subscribeAssistantOpen(() => {
      calls += 1;
    });
    openAssistant();
    assert.equal(getAssistantOpenSnapshot(), true);
    assert.equal(calls, 1);
    openAssistant();
    assert.equal(calls, 1);
    toggleAssistant();
    assert.equal(getAssistantOpenSnapshot(), false);
    assert.equal(calls, 2);
    closeAssistant();
    assert.equal(calls, 2);
    unsub();
    openAssistant();
    assert.equal(calls, 2);
  });

  // Static lazy boundary check: LazyAssistantHost must only import AssistantSidebar lazily.
  const hostSrc = readFileSync(
    join(assistantDir, 'LazyAssistantHost.tsx'),
    'utf8'
  );
  assert.match(
    hostSrc,
    /lazy\(\s*\(\)\s*=>\s*import\(['"]\.\/AssistantSidebar['"]\)\s*\)/
  );
  assert.doesNotMatch(
    hostSrc,
    /import\s+[^;]*from\s+['"]\.\/AssistantSidebar['"]/
  );
  assert.doesNotMatch(hostSrc, /AssistantSidebar\.module\.css/);
}

function testKeyboardShortcutAndViewportOffset(): void {
  assert.equal(
    isAssistantShortcutEvent({
      key: 'j',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    }),
    true
  );
  assert.equal(
    isAssistantShortcutEvent({
      key: 'J',
      metaKey: false,
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
    }),
    true
  );
  assert.equal(
    isAssistantShortcutEvent({
      key: 'j',
      metaKey: true,
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
    }),
    false
  );
  assert.equal(
    isAssistantShortcutEvent({
      key: 'j',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: true,
    }),
    false
  );
  assert.equal(
    isAssistantShortcutEvent({
      key: 'k',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    }),
    false
  );
  assert.equal(
    isAssistantShortcutEvent({
      key: 'j',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    }),
    false
  );
  assert.equal(
    isAssistantShortcutEvent({
      key: 'j',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      repeat: true,
    }),
    false
  );

  // Viewport push CSS variable + open-state data attribute helper.
  const props = new Map<string, string>();
  const attrs = new Map<string, string>();
  const fakeRoot = {
    style: {
      setProperty(name: string, value: string) {
        props.set(name, value);
      },
      removeProperty(name: string) {
        props.delete(name);
      },
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
  } as unknown as HTMLElement;
  applyAssistantViewportOffset(true, fakeRoot);
  assert.equal(
    props.get(ASSISTANT_WIDTH_CSS_VAR),
    `${ASSISTANT_DESKTOP_WIDTH_PX}px`
  );
  assert.equal(attrs.get(ASSISTANT_OPEN_DATA_ATTR), 'true');
  applyAssistantViewportOffset(false, fakeRoot);
  assert.equal(props.get(ASSISTANT_WIDTH_CSS_VAR), '0px');
  assert.equal(attrs.has(ASSISTANT_OPEN_DATA_ATTR), false);
}

function testPageContextExtractionAndQuickPrompts(): void {
  const pdvCtx = extractAssistantPageContext({
    pathname: '/smartphones/iphone-16-pro',
    search: '?storage=256gb',
    locale: 'vi',
    title: 'iPhone 16 Pro | Rate.vn',
    heading: 'iPhone 16 Pro 256GB',
    traySlugs: ['iphone-16-pro', 'samsung-galaxy-s25-ultra'],
  });
  assert.equal(pdvCtx.pageType, 'pdv');
  assert.equal(pdvCtx.category, 'smartphones');
  assert.equal(pdvCtx.slug, 'iphone-16-pro');
  assert.deepEqual(pdvCtx.traySlugs, [
    'iphone-16-pro',
    'samsung-galaxy-s25-ultra',
  ]);
  assert.equal(pdvCtx.title, 'iPhone 16 Pro 256GB');

  const compareCtx = extractAssistantPageContext({
    pathname: '/en/compare/iphone-16-pro-vs-galaxy-s25-ultra',
    locale: 'en',
  });
  assert.equal(compareCtx.pageType, 'compare');
  assert.equal(compareCtx.slug, 'iphone-16-pro-vs-galaxy-s25-ultra');

  const compareQueryCtx = extractAssistantPageContext({
    pathname: '/compare',
    search: '?CAT=laptops&ids=macbook-air-m4,thinkpad-x1',
    locale: 'vi',
  });
  assert.equal(compareQueryCtx.pageType, 'compare');
  assert.equal(compareQueryCtx.category, 'laptops');
  assert.equal(compareQueryCtx.filters?.cat, 'laptops');
  assert.equal(compareQueryCtx.filters?.ids, 'macbook-air-m4,thinkpad-x1');

  // localePrefix: 'never' paths (no /en/ or /cs/ segment) must honor fallbackLocale.
  const enUnprefixedCtx = extractAssistantPageContext(
    { pathname: '/smartphones/iphone-16-pro' },
    'en'
  );
  assert.equal(enUnprefixedCtx.locale, 'en');
  assert.equal(enUnprefixedCtx.pageType, 'pdv');
  assert.match(getAssistantQuickPrompts(enUnprefixedCtx)[0]!, /price|star/i);

  const csUnprefixedCtx = extractAssistantPageContext(
    { pathname: '/smartphones/iphone-16-pro' },
    'cs'
  );
  assert.equal(csUnprefixedCtx.locale, 'cs');
  assert.equal(csUnprefixedCtx.pageType, 'pdv');
  assert.match(getAssistantQuickPrompts(csUnprefixedCtx)[0]!, /cena|hvězd/i);

  const businessCtx = extractAssistantPageContext({
    pathname: '/businesses/pho-thin-lo-duc',
    locale: 'vi',
    heading: 'Pho Thin Lo Duc',
  });
  assert.equal(businessCtx.pageType, 'business');
  assert.equal(businessCtx.slug, 'pho-thin-lo-duc');

  const merchantCtx = extractAssistantPageContext({
    pathname: '/merchants/cellphones-official',
    locale: 'vi',
  });
  assert.equal(merchantCtx.pageType, 'merchant');
  assert.equal(merchantCtx.slug, 'cellphones-official');

  const chainCtx = extractAssistantPageContext({
    pathname: '/cs/chains/the-gioi-di-dong',
    locale: 'cs',
  });
  assert.equal(chainCtx.pageType, 'chain');
  assert.equal(chainCtx.slug, 'the-gioi-di-dong');

  const reviewerCtx = extractAssistantPageContext({
    pathname: '/reviewers/minh-tuan',
    locale: 'vi',
  });
  assert.equal(reviewerCtx.pageType, 'reviewer');
  assert.equal(reviewerCtx.slug, 'minh-tuan');

  const leaderboardCtx = extractAssistantPageContext({
    pathname: '/leaderboard/laptops',
    locale: 'en',
  });
  assert.equal(leaderboardCtx.pageType, 'leaderboard');
  assert.equal(leaderboardCtx.category, 'laptops');

  const dealsCtx = extractAssistantPageContext({
    pathname: '/deals',
    locale: 'vi',
  });
  assert.equal(dealsCtx.pageType, 'deals');

  const inspectCtx = extractAssistantPageContext({
    pathname: '/inspect',
    locale: 'en',
  });
  assert.equal(inspectCtx.pageType, 'inspect');

  const categoryCtx = extractAssistantPageContext({
    pathname: '/earbuds',
    locale: 'cs',
  });
  assert.equal(categoryCtx.pageType, 'category');
  assert.equal(categoryCtx.category, 'earbuds');

  const homeCtx = extractAssistantPageContext({
    pathname: '/',
    locale: 'vi',
  });
  assert.equal(homeCtx.pageType, 'home');

  // Hostile inputs are sanitized cleanly.
  const hostileCtx = extractAssistantPageContext({
    pathname: '/smartphones/__proto__\u0000\uD800',
    search: '?a=1&b=' + 'x'.repeat(500),
    title: 'Evil\u0007Title\uD800',
    heading: 'Bad\nHeading',
    traySlugs: ['__proto__', 'valid-slug-1'],
  });
  assert.equal(hostileCtx.slug, undefined);
  assert.deepEqual(hostileCtx.traySlugs, ['valid-slug-1']);
  assert.equal(HAS_CONTROL_CHAR_RE.test(hostileCtx.title ?? ''), false);
  assert.equal(HAS_LONE_SURROGATE_RE.test(hostileCtx.title ?? ''), false);

  // Quick prompts across all page types & locales: always 3 prompts, zero /10, zero em/en-dashes.
  const sampleContexts = [
    pdvCtx,
    compareCtx,
    categoryCtx,
    leaderboardCtx,
    dealsCtx,
    businessCtx,
    merchantCtx,
    chainCtx,
    reviewerCtx,
    inspectCtx,
    homeCtx,
  ];
  for (const ctx of sampleContexts) {
    for (const locale of LOCALES) {
      const locCtx = { ...ctx, locale };
      const label = getAssistantContextLabel(locCtx);
      assert.ok(label.length > 0);
      assert.doesNotMatch(label, /[\u2013\u2014]/);

      const prompts = getAssistantQuickPrompts(locCtx);
      assert.equal(
        prompts.length,
        3,
        `expected 3 quick prompts for ${ctx.pageType}/${locale}`
      );
      for (const prompt of prompts) {
        assert.ok(prompt.length > 5);
        assert.doesNotMatch(prompt, /\/\s?10(?![\d])/);
        assert.doesNotMatch(prompt, /thang\s+(?:điểm\s+)?10/i);
        assert.doesNotMatch(prompt, /out of 10/i);
        assert.doesNotMatch(prompt, /[\u2013\u2014]/);
      }
    }
  }
}

function testSafeMarkdownAndLinkSanitizer(): void {
  assert.deepEqual(sanitizeAssistantLinkUrl('/smartphones/iphone-16-pro'), {
    href: '/smartphones/iphone-16-pro',
    external: false,
  });
  assert.deepEqual(
    sanitizeAssistantLinkUrl('https://rate.vn/compare?cat=smartphones'),
    {
      href: '/compare?cat=smartphones',
      external: false,
    }
  );
  assert.deepEqual(sanitizeAssistantLinkUrl('https://www.apple.com/iphone/'), {
    href: 'https://www.apple.com/iphone/',
    external: true,
  });

  const blockedUrls = [
    '',
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//evil.example/phish',
    '/\\evil.example/phish',
    '/../secret',
    '/%2e%2e/secret',
    'https://user:pass@example.com/a',
    'http://127.0.0.1:8080/internal',
    'http://localhost:3000/admin',
    'https://rate.vn/ok\uD800',
    '/bad\u0000path',
  ];
  for (const bad of blockedUrls) {
    assert.equal(
      sanitizeAssistantLinkUrl(bad),
      null,
      `sanitizeAssistantLinkUrl must block ${bad}`
    );
  }

  const md = [
    '## Quick verdict',
    '',
    'User rating **★ 4.6** and Expert *★ 4.4* with `OLED 120Hz`.',
    '',
    '- Internal [iPhone 16 Pro](/smartphones/iphone-16-pro)',
    '- External [Apple Specs](https://www.apple.com/iphone/)',
    '- Blocked [XSS](javascript:alert(1))',
    '',
    '1. Check real price history',
    '2. Compare top alternatives',
    '',
    '```json',
    '{"stars": 4.6}',
    '```',
  ].join('\n');

  const html = renderWithIntl(
    'en',
    React.createElement(AssistantMarkdown, { content: md })
  );
  assert.match(html, /<h3>Quick verdict<\/h3>/);
  assert.match(html, /<strong>★ 4\.6<\/strong>/);
  assert.match(html, /<em>★ 4\.4<\/em>/);
  assert.match(html, /<code>OLED 120Hz<\/code>/);
  assert.match(html, /href="\/smartphones\/iphone-16-pro"/);
  assert.match(
    html,
    /href="https:\/\/www\.apple\.com\/iphone\/"[^>]*target="_blank"[^>]*rel="noopener noreferrer nofollow"/
  );
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /XSS/);
  assert.match(html, /<ol><li>Check real price history<\/li>/);
  assert.match(html, /<pre><code>\{&quot;stars&quot;: 4\.6\}<\/code><\/pre>/);
}

function testSseParserAndErrorClassifier(): void {
  // Multi-chunk SSE parsing including split frames & CRLF.
  const first = parseAssistantSseChunk(
    'event: session.status_running\r\ndata: {"status":"running"}\r\n\r\nevent: agent.message_delta\ndata: {"delta":"Hel'
  );
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0]?.event, 'session.status_running');

  const second = parseAssistantSseChunk(
    `${first.rest}lo "}\n\nevent: agent.message_delta\ndata: {"delta":"world"}\n\nevent: session.status_idle\ndata: {"status":"idle"}\n\n`
  );
  assert.equal(second.events.length, 3);
  assert.equal(second.rest, '');

  let state = {
    content: '',
    running: true,
    errorKind: null as AssistantNoticeKind | null,
  };
  for (const evt of [...first.events, ...second.events]) {
    state = reduceAssistantSseEvent(state, evt);
  }
  assert.equal(state.content, 'Hello world');
  assert.equal(state.running, false);
  assert.equal(state.errorKind, null);

  const snapState = reduceAssistantSseEvent(state, {
    event: 'agent.message_snapshot',
    data: { text: 'Full snapshot reply' },
  });
  assert.equal(snapState.content, 'Full snapshot reply');

  const errState = reduceAssistantSseEvent(snapState, {
    event: 'session.error',
    data: { message: 'boom' },
  });
  assert.equal(errState.running, false);
  assert.equal(errState.errorKind, 'generic');

  const restartState = reduceAssistantSseEvent(snapState, {
    event: 'session.error',
    data: { status: 503, code: 'agent_starting' },
  });
  assert.equal(restartState.running, false);
  assert.equal(restartState.errorKind, 'restarting');

  // Exact api.dos.ai wire sequence: run_id capture, agent.message_delta + authoritative agent.message (no double-append),
  // session.status_idle clears runId, and nested session.error.
  let wireState: {
    content: string;
    running: boolean;
    errorKind: AssistantNoticeKind | null;
    runId?: string | null;
  } = {
    content: '',
    running: true,
    errorKind: null,
    runId: null,
  };
  wireState = reduceAssistantSseEvent(wireState, {
    event: 'session.status_running',
    data: { type: 'session.status_running', run_id: 'run_abc123' },
  });
  assert.equal(wireState.runId, 'run_abc123');
  assert.equal(wireState.running, true);

  wireState = reduceAssistantSseEvent(wireState, {
    event: 'agent.message_delta',
    data: { type: 'agent.message_delta', text: 'Final verified answer.' },
  });
  assert.equal(wireState.content, 'Final verified answer.');

  wireState = reduceAssistantSseEvent(wireState, {
    event: 'agent.message',
    data: {
      type: 'agent.message',
      content: [{ type: 'text', text: 'Final verified answer.' }],
    },
  });
  assert.equal(
    wireState.content,
    'Final verified answer.',
    'Authoritative agent.message must replace rather than double-append after agent.message_delta'
  );

  wireState = reduceAssistantSseEvent(wireState, {
    event: 'session.status_idle',
    data: {
      type: 'session.status_idle',
      stop_reason: { type: 'end_turn' },
      run_id: 'run_abc123',
    },
  });
  assert.equal(wireState.running, false);
  assert.equal(wireState.runId, null);

  const nestedErrState = reduceAssistantSseEvent(
    { content: '', running: true, errorKind: null, runId: 'run_abc123' },
    {
      event: 'session.error',
      data: { type: 'session.error', error: { type: 'agent_error' } },
    }
  );
  assert.equal(nestedErrState.running, false);
  assert.equal(nestedErrState.runId, null);
  assert.equal(nestedErrState.errorKind, 'generic');

  // In-stream SSE rate_limit_error preserves known signed-in user tier.
  const userStreamRateLimit = reduceAssistantSseEvent(
    {
      content: '',
      running: true,
      errorKind: null,
      runId: 'run_abc123',
      tier: 'user',
    },
    {
      event: 'session.error',
      data: { type: 'session.error', error: { type: 'rate_limit_error' } },
    }
  );
  assert.equal(userStreamRateLimit.running, false);
  assert.equal(userStreamRateLimit.runId, null);
  assert.equal(userStreamRateLimit.errorKind, 'user_quota');

  // History restoration parser (GET /v1/agent/:id/sessions/:sid/events).
  const restored = parseAssistantHistoryEvents({
    ok: true,
    data: {
      sessionId: 'ses_history_001',
      truncated: false,
      events: [
        {
          type: 'session.status_running',
          run_id: 'run_1',
        },
        {
          type: 'user.message',
          content: [
            {
              type: 'text',
              text: '[PAGE_CONTEXT_JSON]\n{"pageType":"pdv"}\n[/PAGE_CONTEXT_JSON]\n\nCheck real price',
            },
          ],
          created_at: '2026-12-15T07:00:00Z',
        },
        {
          type: 'agent.message',
          content: [{ type: 'text', text: 'Lowest verified price is 22M.' }],
          created_at: '2026-12-15T07:00:02Z',
        },
        {
          type: 'session.status_idle',
          stop_reason: { type: 'end_turn' },
        },
      ],
    },
  });
  assert.equal(restored.length, 2);
  assert.equal(restored[0]?.role, 'user');
  assert.equal(restored[0]?.content, 'Check real price');
  assert.equal(restored[1]?.role, 'assistant');
  assert.equal(restored[1]?.content, 'Lowest verified price is 22M.');

  // Upstream 429 UPSTREAM_RATE_LIMITED with tier field.
  assert.equal(
    classifyAssistantHttpError(429, {
      ok: false,
      error: { code: 'UPSTREAM_RATE_LIMITED', tier: 'user' },
    }),
    'user_quota'
  );
  assert.equal(
    classifyAssistantHttpError(429, {
      ok: false,
      error: { code: 'UPSTREAM_RATE_LIMITED', tier: 'guest' },
    }),
    'guest_quota'
  );

  // Session ID & caller tier extraction.
  assert.equal(
    extractAssistantSessionId({ sessionId: 'sess_abc-123' }),
    'sess_abc-123'
  );
  assert.equal(
    extractAssistantSessionId({ data: { session_id: 'sess.456' } }),
    'sess.456'
  );
  assert.equal(extractAssistantSessionId({ sessionId: '../bad/id' }), null);
  assert.equal(extractAssistantSessionId(null), null);

  assert.equal(
    extractAssistantCallerTier({
      ok: true,
      data: { sessionId: 'ses_restored_001', tier: 'user', events: [] },
    }),
    'user'
  );
  assert.equal(
    extractAssistantCallerTier({ ok: true, data: { tier: 'guest' } }),
    'guest'
  );
  assert.equal(extractAssistantCallerTier({ tier: 'user' }), 'user');
  assert.equal(extractAssistantCallerTier({ data: { tier: 'admin' } }), null);
  assert.equal(
    extractAssistantCallerTier(Object.create({ tier: 'user' })),
    null
  );
  assert.equal(
    extractAssistantCallerTier({ data: Object.create({ tier: 'user' }) }),
    null
  );
  assert.equal(extractAssistantCallerTier(null), null);

  // HTTP error classification including non-JSON 429 fallbackTier forwarding.
  assert.equal(classifyAssistantHttpError(429, null, 'user'), 'user_quota');
  assert.equal(classifyAssistantHttpError(429, null, 'guest'), 'guest_quota');
  assert.equal(classifyAssistantHttpError(429, null, null), 'guest_quota');
  assert.equal(
    classifyAssistantHttpError(429, { error: { tier: 'guest' } }, 'user'),
    'guest_quota'
  );
  assert.equal(
    classifyAssistantHttpError(429, { tier: 'guest', limit: 10 }),
    'guest_quota'
  );
  assert.equal(
    classifyAssistantHttpError(429, { authenticated: false }),
    'guest_quota'
  );
  assert.equal(
    classifyAssistantHttpError(429, { tier: 'user', authenticated: true }),
    'user_quota'
  );
  assert.equal(
    classifyAssistantHttpError(429, { authenticated: true, limit: 15 }),
    'user_quota'
  );
  assert.equal(
    classifyAssistantHttpError(429, {
      error: { code: 'RATE_LIMITED' },
      authenticated: true,
    }),
    'user_quota'
  );
  assert.equal(
    classifyAssistantHttpError(429, {
      error: { code: 'RATE_LIMITED' },
      loginUnlocksHigherQuota: false,
    }),
    'user_quota'
  );
  // Site-wide global cap classifies as global_quota for both guests and signed-in users (no misleading sign-in CTA).
  assert.equal(
    classifyAssistantHttpError(429, {
      ok: false,
      error: {
        code: 'GLOBAL_QUOTA_EXCEEDED',
        tier: 'guest',
        quotaScope: 'global_daily',
        limitPerDay: 10,
      },
    }),
    'global_quota'
  );
  assert.equal(
    classifyAssistantHttpError(429, {
      ok: false,
      error: {
        code: 'GLOBAL_QUOTA_EXCEEDED',
        tier: 'user',
        quotaScope: 'global_daily',
        limitPerDay: 50,
      },
    }),
    'global_quota'
  );
  assert.equal(
    classifyAssistantHttpError(
      429,
      {
        error: {
          code: 'RATE_LIMITED',
          quotaScope: 'global_daily',
          tier: 'guest',
        },
      },
      'user'
    ),
    'global_quota'
  );
  // Unused quotaScope === 'global' branch was removed (DOS/Rate#4198): falls through to tier classification.
  assert.equal(
    classifyAssistantHttpError(429, {
      error: { code: 'RATE_LIMITED', quotaScope: 'global', tier: 'user' },
    }),
    'user_quota'
  );
  assert.equal(
    classifyAssistantHttpError(429, {
      error: { code: 'RATE_LIMITED', quotaScope: 'global', tier: 'guest' },
    }),
    'guest_quota'
  );
  // Shared guest global sub-cap classifies as guest_global_quota (DOS.Me sign-in CTA unlocks reserved member capacity).
  assert.equal(
    classifyAssistantHttpError(429, {
      ok: false,
      error: {
        code: 'GUEST_GLOBAL_QUOTA_EXCEEDED',
        tier: 'guest',
        quotaScope: 'guest_global_daily',
        limitPerDay: 10,
        loginUnlocksDailyLimit: 50,
      },
    }),
    'guest_global_quota'
  );
  assert.equal(
    classifyAssistantHttpError(
      429,
      {
        error: {
          code: 'RATE_LIMITED',
          quotaScope: 'guest_global_daily',
          tier: 'guest',
        },
      },
      'user'
    ),
    'guest_global_quota'
  );
  // 503 QUOTA_STORE_UNAVAILABLE renders dedicated quota_unavailable notice instead of restarting (DOS/Rate#4198).
  assert.equal(
    classifyAssistantHttpError(503, {
      ok: false,
      error: { code: 'QUOTA_STORE_UNAVAILABLE', retryAfterSeconds: 5 },
    }),
    'quota_unavailable'
  );
  assert.equal(
    classifyAssistantHttpError(503, { code: 'QUOTA_STORE_UNAVAILABLE' }),
    'quota_unavailable'
  );
  assert.equal(
    classifyAssistantHttpError(503, { code: 'RESTARTING' }),
    'restarting'
  );
  assert.equal(
    classifyAssistantHttpError(503, {
      ok: false,
      error: { code: 'AGENT_STARTING' },
    }),
    'restarting'
  );
  assert.equal(
    classifyAssistantHttpError(503, {
      ok: false,
      error: { code: 'ASSISTANT_UNAVAILABLE' },
    }),
    'restarting'
  );
  assert.equal(classifyAssistantHttpError(503, null), 'restarting');
  assert.equal(classifyAssistantHttpError(500, {}), 'generic');

  // SSE session.error reducer parity for QUOTA_STORE_UNAVAILABLE and GUEST_GLOBAL_QUOTA_EXCEEDED.
  assert.equal(
    reduceAssistantSseEvent(
      { content: '', running: true, errorKind: null },
      {
        event: 'session.error',
        data: { status: 503, error: { code: 'QUOTA_STORE_UNAVAILABLE' } },
      }
    ).errorKind,
    'quota_unavailable'
  );
  assert.equal(
    reduceAssistantSseEvent(
      { content: '', running: true, errorKind: null },
      {
        event: 'session.error',
        data: {
          status: 429,
          error: {
            code: 'GUEST_GLOBAL_QUOTA_EXCEEDED',
            quotaScope: 'guest_global_daily',
          },
        },
      }
    ).errorKind,
    'guest_global_quota'
  );
}

function testSidebarSsrAndStaticGuards(): void {
  for (const locale of LOCALES) {
    const html = renderWithIntl(
      locale,
      React.createElement(AssistantSidebar, { onClose: () => {} })
    );
    const assistantCopy = messagesForLocale(locale).rate.assistant as Record<
      string,
      string
    >;
    assert.match(html, /data-testid="assistant-sidebar"/);
    assert.match(html, /data-testid="assistant-context-bar"/);
    assert.match(html, /data-testid="assistant-quick-prompts"/);
    assert.match(html, /data-testid="assistant-close-btn"/);
    assert.match(html, /data-testid="assistant-send-btn"/);
    assert.match(html, /data-testid="assistant-privacy-link"/);
    assert.match(html, /href="\/privacy-policy"/);
    assert.ok(
      html.includes(assistantCopy.privacy!),
      `AssistantSidebar (${locale}) must render localized privacy link text`
    );
    assert.doesNotMatch(html, /[\u2013\u2014]/);
  }

  // Locale parity & size budget (< 1200 B raw per locale).
  const viAssistant = viMessages.rate.assistant as Record<string, string>;
  const enAssistant = enMessages.rate.assistant as Record<string, string>;
  const csAssistant = csMessages.rate.assistant as Record<string, string>;
  const viKeys = Object.keys(viAssistant).sort();
  assert.deepEqual(Object.keys(enAssistant).sort(), viKeys);
  assert.deepEqual(Object.keys(csAssistant).sort(), viKeys);
  assert.ok(viKeys.length >= 15);
  for (const [loc, obj] of [
    ['vi', viAssistant],
    ['en', enAssistant],
    ['cs', csAssistant],
  ] as const) {
    const rawBytes = Buffer.byteLength(JSON.stringify(obj), 'utf8');
    assert.ok(
      rawBytes < 1200,
      `rate.assistant (${loc}) must stay under 1200 raw bytes, got ${rawBytes}`
    );
    for (const [k, v] of Object.entries(obj)) {
      assert.doesNotMatch(v, /[\u2013\u2014]/, `${loc}.${k} has em/en-dash`);
      assert.doesNotMatch(v, /\/\s?10(?![\d])/, `${loc}.${k} has /10`);
      assert.doesNotMatch(
        v,
        /thang\s+(?:điểm\s+)?10/i,
        `${loc}.${k} has thang 10`
      );
    }
  }

  // Source guards: zero dangerouslySetInnerHTML, zero em/en-dashes, zero hardcoded hex colors in CSS module.
  const assistantFiles = [
    'assistant-context.ts',
    'assistant-markdown.tsx',
    'AssistantSidebar.module.css',
    'AssistantSidebar.tsx',
    'LazyAssistantHost.tsx',
  ];
  for (const file of assistantFiles) {
    const src = readFileSync(join(assistantDir, file), 'utf8');
    assert.doesNotMatch(
      src,
      /dangerouslySetInnerHTML/,
      `${file} must not use dangerouslySetInnerHTML`
    );
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]/,
      `${file} must not contain em/en-dashes`
    );
  }

  const cssSrc = readFileSync(
    join(assistantDir, 'AssistantSidebar.module.css'),
    'utf8'
  );
  const cssWithoutComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(
    cssWithoutComments,
    /#[0-9a-fA-F]{3,8}\b/,
    'AssistantSidebar.module.css must use --rate-* tokens, not hardcoded hex colors'
  );
  assert.match(cssSrc, /var\(--rate-assistant-width/);
  // Mobile overlay z-index sits above .ft-top (999999) and .rate-skip-link (1000000).
  assert.match(cssSrc, /z-index:\s*1000001/);
  assert.match(cssSrc, /z-index:\s*1000002/);
  // WCAG AA light/dark contrast tokens on muted footer copy and accent links.
  assert.match(cssSrc, /\.disclaimer\s*\{[^}]*var\(--rate-fg-secondary\)/);
  assert.match(cssSrc, /\.disclaimerLink\s*\{[^}]*var\(--rate-ink-primary\)/);
  assert.match(cssSrc, /\.markdownLink\s*\{[^}]*var\(--rate-ink-primary\)/);
  assert.match(cssSrc, /\.stopBtn\s*\{[^}]*var\(--rate-ink-primary\)/);
  // Balanced composer textarea vertical padding & line-height inside 44px min-height (DOS/Rate#4113).
  assert.match(
    cssSrc,
    /\.textarea\s*\{[^}]*box-sizing:\s*border-box[^}]*padding:\s*0\.6875rem 0\.75rem[^}]*line-height:\s*1\.25rem/s
  );

  // Layout coordination checks.
  const pageShellSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/components/page-shell.tsx'),
    'utf8'
  );
  assert.match(pageShellSrc, /--rate-assistant-width/);
  assert.match(pageShellSrc, /LazyAssistantHost/);

  const backToTopSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/components/back-to-top.tsx'),
    'utf8'
  );
  assert.match(backToTopSrc, /--rate-assistant-width/);

  const traySrc = readFileSync(
    join(webSrcDir, 'components/compare/CompareTrayBarContent.tsx'),
    'utf8'
  );
  assert.match(traySrc, /--rate-assistant-width/);

  // BFF contract endpoints exist in AssistantSidebar.
  const sidebarSrc = readFileSync(
    join(assistantDir, 'AssistantSidebar.tsx'),
    'utf8'
  );
  assert.match(sidebarSrc, /\/api\/v1\/rate\/assistant\/sessions/);
  assert.match(sidebarSrc, /\/api\/v1\/rate\/assistant\/messages/);
  assert.match(sidebarSrc, /\/api\/v1\/rate\/assistant\/interrupt/);
  assert.match(sidebarSrc, /data-testid="assistant-global-quota"/);
  assert.match(sidebarSrc, /data-testid="assistant-guest-global-quota"/);
  assert.match(sidebarSrc, /data-testid="assistant-quota-unavailable"/);
  // Mobile backdrop stays live inside inertOutside so tapping outside closes the drawer.
  assert.match(sidebarSrc, /inertOutside\(keepLive\)/);
  assert.match(sidebarSrc, /backdrop \? \[panel, backdrop\] : \[panel\]/);
  // IME composition guard on Enter.
  assert.match(sidebarSrc, /event\.nativeEvent\.isComposing/);
  // Hydrate callerTierRef from GET /sessions and forward it on non-JSON 429 fallback (DOS/Rate#4113).
  assert.match(
    sidebarSrc,
    /const restoredTier = extractAssistantCallerTier\(payload\)/
  );
  assert.match(
    sidebarSrc,
    /classifyAssistantHttpError\(\s*msgRes\.status,\s*errBody,\s*callerTierRef\.current\s*\)/
  );
  assert.match(
    sidebarSrc,
    /classifyAssistantHttpError\(\s*sessionRes\.status,\s*errBody,\s*callerTierRef\.current\s*\)/
  );
  assert.match(
    sidebarSrc,
    /persistSessionId\(null\);\s*callerTierRef\.current = null;/
  );
  assert.match(
    sidebarSrc,
    /tier:\s*callerTierRef\.current \?\? reducerState\.tier/
  );
  // Shared abort + keepalive interrupt helper wired into Close, unmount, Stop, and New Chat (DOS/Rate#4133).
  assert.match(
    sidebarSrc,
    /const abortActiveStreamAndInterrupt = useCallback\(\(\) => \{\s*abortAssistantStreamAndInterrupt\(\{/
  );
  assert.match(
    sidebarSrc,
    /const handleClose = useCallback\(\(\) => \{\s*abortActiveStreamAndInterrupt\(\);\s*onClose\(\);\s*\}/
  );
  assert.match(
    sidebarSrc,
    /return \(\) => \{\s*abortActiveStreamAndInterrupt\(\);\s*restoreTriggerFocus\(previousFocusRef\.current\);\s*\};/
  );
  assert.match(
    sidebarSrc,
    /const handleStop = useCallback\(\(\) => \{\s*abortActiveStreamAndInterrupt\(\);/
  );
  assert.match(
    sidebarSrc,
    /const handleNewChat = useCallback\(\(\) => \{\s*abortActiveStreamAndInterrupt\(\);[\s\S]*?persistSessionId\(null\);/
  );

  // Open-sidebar PDV push layout coordination (DOS/Rate#4109).
  const productScssSrc = readFileSync(
    join(webSrcDir, 'app/style/scss/_product.scss'),
    'utf8'
  );
  assert.match(productScssSrc, /:root\[data-rate-assistant-open='true'\]/);
  assert.match(productScssSrc, /\.rate-pdv-shell/);
  assert.match(productScssSrc, /\.rate-pdv-hero-grid/);

  const pdvPageSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx'),
    'utf8'
  );
  assert.match(pdvPageSrc, /rate-pdv-shell/);
  assert.match(pdvPageSrc, /rate-pdv-hero-grid/);
}

interface SidebarChatHarness {
  messages: AssistantChatMessage[];
  draft: string;
  streaming: boolean;
  notice: AssistantNoticeKind | null;
  persistedSessionId: string | null;
  readonly abortRef: { current: AbortController | null };
  readonly sessionIdRef: { current: string | null };
  readonly activeRunIdRef: { current: string | null };
  readonly callerTierRef: { current: 'guest' | 'user' | null };
  readonly persistSessionId: (sid: string | null) => void;
  readonly abortActiveStreamAndInterrupt: (fetchImpl?: typeof fetch) => boolean;
  readonly send: (rawText: string, fetchImpl: typeof fetch) => Promise<void>;
}

function createSidebarChatHarness(initial?: {
  sessionId?: string | null;
  tier?: 'guest' | 'user' | null;
  messages?: AssistantChatMessage[];
  draft?: string;
}): SidebarChatHarness {
  const initialSid = initial?.sessionId ?? null;
  const harness: SidebarChatHarness = {
    messages: initial?.messages ? [...initial.messages] : [],
    draft: initial?.draft ?? '',
    streaming: false,
    notice: null,
    persistedSessionId: initialSid,
    abortRef: { current: null },
    sessionIdRef: { current: initialSid },
    activeRunIdRef: { current: null },
    callerTierRef: { current: initial?.tier ?? null },
    persistSessionId(sid: string | null) {
      harness.sessionIdRef.current = sid;
      harness.persistedSessionId = sid;
    },
    abortActiveStreamAndInterrupt(fetchImpl?: typeof fetch) {
      return abortAssistantStreamAndInterrupt(
        {
          abortRef: harness.abortRef,
          sessionIdRef: harness.sessionIdRef,
          activeRunIdRef: harness.activeRunIdRef,
        },
        fetchImpl
      );
    },
    async send(rawText: string, fetchImpl: typeof fetch) {
      const freshContext = extractAssistantPageContext({
        pathname: '/smartphones/iphone-16-pro',
        locale: 'vi',
      });
      await sendAssistantChatMessage({
        rawText,
        freshContext,
        abortRef: harness.abortRef,
        sessionIdRef: harness.sessionIdRef,
        activeRunIdRef: harness.activeRunIdRef,
        callerTierRef: harness.callerTierRef,
        persistSessionId: harness.persistSessionId,
        setContext: () => {},
        setNotice: (next) => {
          harness.notice = next;
        },
        setDraft: (updater) => {
          harness.draft =
            typeof updater === 'function' ? updater(harness.draft) : updater;
        },
        setStreaming: (next) => {
          harness.streaming = next;
        },
        setMessages: (updater) => {
          harness.messages =
            typeof updater === 'function' ? updater(harness.messages) : updater;
        },
        fetchImpl,
      });
    },
  };
  return harness;
}

function makeSseStreamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

async function testStaleSessionAutoRecovery(): Promise<void> {
  // 1. Cached session returning 403 or 404 transparently rotates session once and retries /messages.
  for (const staleStatus of [403, 404] as const) {
    const harness = createSidebarChatHarness({
      sessionId: `ses_stale_cached_${staleStatus}`,
      tier: 'guest',
    });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let staleBodyCancelled = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === '/api/v1/rate/assistant/messages' && calls.length === 1) {
        return {
          ok: false,
          status: staleStatus,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          body: {
            cancel: () => {
              staleBodyCancelled += 1;
              return Promise.resolve();
            },
          },
          json: async () => ({
            ok: false,
            error: { code: 'SESSION_NOT_FOUND' },
          }),
        } as unknown as Response;
      }
      if (url === '/api/v1/rate/assistant/sessions') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { sessionId: `ses_fresh_after_${staleStatus}`, tier: 'user' },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/api/v1/rate/assistant/messages' && calls.length === 3) {
        return makeSseStreamResponse([
          'event: session.status_running\ndata: {"type":"session.status_running","run_id":"run_recovered_1"}\n\n',
          'event: agent.message_delta\ndata: {"type":"agent.message_delta","text":"Recovered ★ 4.7 answer."}\n\n',
          'event: session.status_idle\ndata: {"type":"session.status_idle","run_id":"run_recovered_1"}\n\n',
        ]);
      }
      throw new Error(`Unexpected fetch call: ${url} (#${calls.length})`);
    };

    await harness.send('Check real price after stale session', mockFetch);

    assert.equal(
      calls.length,
      3,
      `Expected 3 fetch calls for stale ${staleStatus} recovery`
    );
    assert.equal(calls[0]?.url, '/api/v1/rate/assistant/messages');
    assert.equal(
      JSON.parse(String(calls[0]?.init?.body)).sessionId,
      `ses_stale_cached_${staleStatus}`
    );
    assert.equal(staleBodyCancelled, 1);
    assert.equal(calls[1]?.url, '/api/v1/rate/assistant/sessions');
    assert.equal(calls[2]?.url, '/api/v1/rate/assistant/messages');
    assert.equal(
      JSON.parse(String(calls[2]?.init?.body)).sessionId,
      `ses_fresh_after_${staleStatus}`
    );
    assert.equal(
      harness.sessionIdRef.current,
      `ses_fresh_after_${staleStatus}`
    );
    assert.equal(harness.persistedSessionId, `ses_fresh_after_${staleStatus}`);
    assert.equal(harness.callerTierRef.current, 'user');
    assert.equal(harness.notice, null);
    assert.equal(harness.draft, '');
    assert.equal(harness.streaming, false);
    assert.equal(harness.messages.length, 2);
    assert.equal(harness.messages[0]?.role, 'user');
    assert.equal(
      harness.messages[0]?.content,
      'Check real price after stale session'
    );
    assert.equal(harness.messages[1]?.role, 'assistant');
    assert.equal(harness.messages[1]?.content, 'Recovered ★ 4.7 answer.');
  }

  // 2. Freshly created session (no cached session) returning 403/404 does NOT retry.
  for (const freshFailStatus of [403, 404] as const) {
    const harness = createSidebarChatHarness({ sessionId: null });
    const calls: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/v1/rate/assistant/sessions') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { sessionId: 'ses_fresh_created_01', tier: 'guest' },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ ok: false, error: { code: 'FORBIDDEN' } }),
        {
          status: freshFailStatus,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    };

    await harness.send('Prompt on fresh session', mockFetch);

    assert.deepEqual(
      calls,
      ['/api/v1/rate/assistant/sessions', '/api/v1/rate/assistant/messages'],
      `Fresh session returning ${freshFailStatus} must not loop or retry`
    );
    assert.equal(harness.sessionIdRef.current, null);
    assert.equal(harness.persistedSessionId, null);
    assert.equal(harness.callerTierRef.current, null);
    assert.equal(harness.notice, 'generic');
    assert.equal(harness.messages.length, 0);
    assert.equal(harness.draft, 'Prompt on fresh session');
  }

  // 3. Cached session returning 404 where the single retry ALSO returns 404 stops after 1 retry.
  {
    const harness = createSidebarChatHarness({
      sessionId: 'ses_cached_double_404',
      tier: 'user',
    });
    const calls: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/v1/rate/assistant/sessions') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { sessionId: 'ses_rotated_still_404', tier: 'user' },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      );
    };

    await harness.send('Single retry cap prompt', mockFetch);

    assert.deepEqual(calls, [
      '/api/v1/rate/assistant/messages',
      '/api/v1/rate/assistant/sessions',
      '/api/v1/rate/assistant/messages',
    ]);
    assert.equal(harness.sessionIdRef.current, null);
    assert.equal(harness.persistedSessionId, null);
    assert.equal(harness.notice, 'generic');
    assert.equal(harness.messages.length, 0);
    assert.equal(harness.draft, 'Single retry cap prompt');
  }
}

async function testDraftPreservationAndOrphanBubbleCleanup(): Promise<void> {
  const priorHistory: AssistantChatMessage[] = [
    { id: 'u_prev', role: 'user', content: 'Previous question' },
    { id: 'a_prev', role: 'assistant', content: 'Previous ★ 4.5 answer' },
  ];

  // 1. Session creation failure (503) removes both new user & assistant bubbles and restores draft.
  {
    const harness = createSidebarChatHarness({ messages: priorHistory });
    await harness.send('Compare battery life', async () => {
      return new Response(JSON.stringify({ code: 'RESTARTING' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    assert.deepEqual(harness.messages, priorHistory);
    assert.equal(harness.draft, 'Compare battery life');
    assert.equal(harness.notice, 'restarting');
    assert.equal(harness.streaming, false);
  }

  // 2. Message POST non-ok (429 user quota) removes both new bubbles and restores draft.
  {
    const harness = createSidebarChatHarness({
      sessionId: 'ses_valid_001',
      tier: 'user',
      messages: priorHistory,
    });
    await harness.send('Show price history', async () => {
      return new Response(null, { status: 429 });
    });
    assert.deepEqual(harness.messages, priorHistory);
    assert.equal(harness.draft, 'Show price history');
    assert.equal(harness.notice, 'user_quota');
  }

  // 2b. Message POST non-ok (429 GLOBAL_QUOTA_EXCEEDED for guest) sets global_quota instead of guest_quota.
  {
    const harness = createSidebarChatHarness({
      sessionId: 'ses_valid_global',
      tier: 'guest',
      messages: priorHistory,
    });
    await harness.send('Check live deals', async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'GLOBAL_QUOTA_EXCEEDED',
            tier: 'guest',
            quotaScope: 'global_daily',
            limitPerDay: 10,
            retryAfterSeconds: 3600,
          },
        }),
        {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    });
    assert.deepEqual(harness.messages, priorHistory);
    assert.equal(harness.draft, 'Check live deals');
    assert.equal(harness.notice, 'global_quota');
  }

  // 2c. Message POST non-ok (429 GUEST_GLOBAL_QUOTA_EXCEEDED) sets guest_global_quota and preserves draft.
  {
    const harness = createSidebarChatHarness({
      sessionId: 'ses_valid_guest_global',
      tier: 'guest',
      messages: priorHistory,
    });
    await harness.send('Compare laptops', async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'GUEST_GLOBAL_QUOTA_EXCEEDED',
            tier: 'guest',
            quotaScope: 'guest_global_daily',
            limitPerDay: 10,
            loginUnlocksDailyLimit: 50,
            retryAfterSeconds: 3600,
          },
        }),
        {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    });
    assert.deepEqual(harness.messages, priorHistory);
    assert.equal(harness.draft, 'Compare laptops');
    assert.equal(harness.notice, 'guest_global_quota');
  }

  // 2d. Message POST non-ok (503 QUOTA_STORE_UNAVAILABLE) sets quota_unavailable instead of restarting.
  {
    const harness = createSidebarChatHarness({
      sessionId: 'ses_valid_quota_unavailable',
      tier: 'user',
      messages: priorHistory,
    });
    await harness.send('Verify price drop', async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'QUOTA_STORE_UNAVAILABLE',
            retryAfterSeconds: 5,
          },
        }),
        {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    });
    assert.deepEqual(harness.messages, priorHistory);
    assert.equal(harness.draft, 'Verify price drop');
    assert.equal(harness.notice, 'quota_unavailable');
  }

  // 3. Empty JSON / missing stream body removes both new bubbles and restores draft.
  {
    const harness = createSidebarChatHarness({
      sessionId: 'ses_valid_002',
      messages: priorHistory,
    });
    await harness.send('Check merchant warranty', async () => {
      return new Response(JSON.stringify({ ok: true, text: '' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    assert.deepEqual(harness.messages, priorHistory);
    assert.equal(harness.draft, 'Check merchant warranty');
    assert.equal(harness.notice, 'generic');
  }

  // 4. Network throw (non-AbortError) before any streamed chars removes both bubbles and restores draft,
  //    but does NOT overwrite non-empty draft if the user already started typing something new.
  {
    const harness = createSidebarChatHarness({
      sessionId: 'ses_valid_003',
      messages: priorHistory,
    });
    await harness.send('Original failed prompt', async () => {
      harness.draft = 'User typed something new';
      throw new Error('Network connection reset');
    });
    assert.deepEqual(harness.messages, priorHistory);
    assert.equal(
      harness.draft,
      'User typed something new',
      'Must not clobber non-empty composer draft'
    );
    assert.equal(harness.notice, 'generic');
  }

  // 5. Partial assistant output ALREADY streamed before a mid-stream error keeps BOTH user bubble and partial reply intact.
  {
    const harness = createSidebarChatHarness({
      sessionId: 'ses_valid_004',
      messages: priorHistory,
    });
    const encoder = new TextEncoder();
    let step = 0;
    const partialStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        step += 1;
        if (step === 1) {
          controller.enqueue(
            encoder.encode(
              'event: agent.message_delta\ndata: {"type":"agent.message_delta","text":"Partial verified ★ 4.6 reply"}\n\n'
            )
          );
          return;
        }
        controller.error(new Error('Stream dropped mid-reply'));
      },
    });

    await harness.send('Ask with partial stream', async () => {
      return new Response(partialStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    assert.equal(harness.messages.length, 4);
    assert.equal(harness.messages[2]?.role, 'user');
    assert.equal(harness.messages[2]?.content, 'Ask with partial stream');
    assert.equal(harness.messages[3]?.role, 'assistant');
    assert.equal(harness.messages[3]?.content, 'Partial verified ★ 4.6 reply');
    assert.equal(
      harness.draft,
      '',
      'Draft must stay cleared when partial assistant text was preserved in chat'
    );
    assert.equal(harness.notice, 'generic');
  }
}

async function testStreamInterruptOnStopNewChatCloseAndUnmount(): Promise<void> {
  for (const action of ['stop', 'newChat', 'close', 'unmount'] as const) {
    const harness = createSidebarChatHarness({
      sessionId: `ses_active_${action}`,
      tier: 'user',
    });
    const interruptCalls: Array<{ url: string; init?: RequestInit }> = [];
    let releaseStreamRead!: () => void;

    const encoder = new TextEncoder();
    let chunkDelivered = false;
    const controlledStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!chunkDelivered) {
          chunkDelivered = true;
          controller.enqueue(
            encoder.encode(
              `event: session.status_running\ndata: {"type":"session.status_running","run_id":"run_${action}_01"}\n\n`
            )
          );
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          releaseStreamRead = () => {
            controller.close();
            resolve();
          };
        });
      },
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === '/api/v1/rate/assistant/interrupt') {
        interruptCalls.push({ url, init });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/api/v1/rate/assistant/messages') {
        init?.signal?.addEventListener('abort', () => {
          releaseStreamRead?.();
        });
        return new Response(controlledStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const sendPromise = harness.send(`Active prompt for ${action}`, mockFetch);
    // Allow first SSE frame (session.status_running) to be processed.
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(harness.activeRunIdRef.current, `run_${action}_01`);
    assert.ok(harness.abortRef.current !== null);
    const activeSignal = harness.abortRef.current!.signal;
    assert.equal(activeSignal.aborted, false);

    if (action === 'stop') {
      const sent = harness.abortActiveStreamAndInterrupt(mockFetch);
      assert.equal(sent, true);
      // Duplicate Stop click must not fire a second interrupt.
      assert.equal(harness.abortActiveStreamAndInterrupt(mockFetch), false);
    } else if (action === 'newChat') {
      // handleNewChat calls abortActiveStreamAndInterrupt() BEFORE persistSessionId(null).
      const sent = harness.abortActiveStreamAndInterrupt(mockFetch);
      harness.persistSessionId(null);
      assert.equal(sent, true);
      assert.equal(harness.sessionIdRef.current, null);
    } else if (action === 'close') {
      // handleClose calls abortActiveStreamAndInterrupt(), then unmount cleanup runs it again.
      const sentOnClose = harness.abortActiveStreamAndInterrupt(mockFetch);
      const sentOnSubsequentUnmount =
        harness.abortActiveStreamAndInterrupt(mockFetch);
      assert.equal(sentOnClose, true);
      assert.equal(
        sentOnSubsequentUnmount,
        false,
        'Unmount after handleClose must not send duplicate interrupt'
      );
    } else {
      // Direct unmount while streaming (e.g. Cmd/Ctrl+J toggle).
      const sentOnUnmount = harness.abortActiveStreamAndInterrupt(mockFetch);
      assert.equal(sentOnUnmount, true);
    }

    assert.equal(activeSignal.aborted, true);
    assert.equal(harness.abortRef.current, null);
    assert.equal(harness.activeRunIdRef.current, null);
    await sendPromise;

    assert.equal(
      interruptCalls.length,
      1,
      `Expected exactly 1 interrupt POST for ${action}`
    );
    assert.equal(interruptCalls[0]?.init?.method, 'POST');
    assert.equal(interruptCalls[0]?.init?.credentials, 'same-origin');
    assert.equal(interruptCalls[0]?.init?.redirect, 'error');
    assert.equal(interruptCalls[0]?.init?.keepalive, true);
    assert.deepEqual(JSON.parse(String(interruptCalls[0]?.init?.body)), {
      sessionId: `ses_active_${action}`,
      runId: `run_${action}_01`,
    });
  }
}

async function main(): Promise<void> {
  testFeatureFlagAndLazyBoundary();
  testKeyboardShortcutAndViewportOffset();
  testPageContextExtractionAndQuickPrompts();
  testSafeMarkdownAndLinkSanitizer();
  testSseParserAndErrorClassifier();
  testSidebarSsrAndStaticGuards();
  await testStaleSessionAutoRecovery();
  await testDraftPreservationAndOrphanBubbleCleanup();
  await testStreamInterruptOnStopNewChatCloseAndUnmount();
  console.log('✅ assistant sidebar suite passed');
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
