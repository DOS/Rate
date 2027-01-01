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
  ASSISTANT_DESKTOP_MIN_WIDTH_PX,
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
  ASSISTANT_DESKTOP_PUSH_QUERY,
  ASSISTANT_OPEN_DATA_ATTR,
  abortAssistantStreamAndInterrupt,
  applyAssistantViewportOffset,
  classifyAssistantHttpError,
  extractAssistantCallerTier,
  extractAssistantCitedCatalogItems,
  extractAssistantSessionId,
  getAssistantCitationCompareSlug,
  getAssistantCitationWatchKey,
  isAssistantWatchPriceEligible,
  isRetryableAssistantNotice,
  parseAssistantHistoryEvents,
  parseAssistantSseChunk,
  reduceAssistantSseEvent,
  resolveAssistantCitedVersusHref,
  resolveAssistantEscapeAction,
  resolveAssistantLayoutMode,
  saveAssistantCustomWatchlistTarget,
  sendAssistantChatMessage,
  toggleAssistantCitedCompareItem,
  toggleAssistantCitedWatchlistItem,
  type AssistantChatMessage,
  type AssistantNoticeKind,
} from '../AssistantSidebar';
import { clearCompareTray, getCompareTray } from '../../compare/compare-tray';
import {
  getWatchlist,
  removeWatchlistItem,
} from '../../watchlist/watchlist-store';

const testDir = dirname(fileURLToPath(import.meta.url));
const assistantDir = join(testDir, '..');
const webSrcDir = join(assistantDir, '..', '..');

const LOCALES = ['vi', 'en'] as const;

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
  return locale === 'vi' ? viMessages : enMessages;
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
    // Keep non-compact accessible name aligned with visible label (WCAG 2.2 AA label-content-name-mismatch).
    assert.match(triggerHtml, /aria-label="Hỏi Rate AI"/);
    assert.match(triggerHtml, /title="Mở Rate AI \(Cmd\+J\)"/);
    assert.match(
      triggerHtml,
      new RegExp(`aria-controls="${ASSISTANT_SIDEBAR_ID}"`)
    );
    assert.match(triggerHtml, /aria-expanded="false"/);
    assert.match(triggerHtml, /aria-hidden="true"/);
    assert.ok(
      triggerHtml.includes('href="/img/icons.svg?v=5#rate-icon-starFill"'),
      'AssistantTrigger must use unboxed starFill sprite symbol'
    );
    assert.equal(
      triggerHtml.includes('#rate-icon-star"'),
      false,
      'AssistantTrigger must not use boxed rate-icon-star tile'
    );

    const compactHtml = renderWithIntl(
      'en',
      React.createElement(AssistantTrigger, { compact: true })
    );
    assert.match(compactHtml, /data-testid="assistant-trigger-btn"/);
    assert.match(compactHtml, /aria-label="Open Rate AI assistant \(Cmd\+J\)"/);
    assert.doesNotMatch(compactHtml, /Ask Rate AI/);
    assert.ok(
      compactHtml.includes('href="/img/icons.svg?v=5#rate-icon-starFill"'),
      'compact AssistantTrigger must use unboxed starFill sprite symbol'
    );
    assert.equal(
      compactHtml.includes('#rate-icon-star"'),
      false,
      'compact AssistantTrigger must not use boxed rate-icon-star tile'
    );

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
    title: 'iPhone 16 Pro | Rate',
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
  assert.equal(csUnprefixedCtx.locale, 'vi');
  assert.equal(csUnprefixedCtx.pageType, 'pdv');
  assert.match(getAssistantQuickPrompts(csUnprefixedCtx)[0]!, /giá|sao/i);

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
    pathname: '/en/chains/the-gioi-di-dong',
    locale: 'en',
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
    locale: 'en',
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
    assert.match(html, /<dialog\b[^>]*data-testid="assistant-sidebar"/);
    assert.match(html, /data-layout="overlay"/);
    assert.match(html, /closedby="any"/);
    assert.doesNotMatch(html, /role="dialog"/);
    assert.doesNotMatch(html, /aria-modal=/);
    assert.doesNotMatch(html, /data-testid="assistant-backdrop"/);
    assert.match(html, /data-testid="assistant-context-bar"/);
    assert.ok(
      html.includes('href="/img/icons.svg?v=5#rate-icon-starFill"'),
      `AssistantSidebar (${locale}) header must use unboxed starFill sprite symbol`
    );
    assert.equal(
      html.includes('#rate-icon-star"'),
      false,
      `AssistantSidebar (${locale}) must not use boxed rate-icon-star tile`
    );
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
  const viKeys = Object.keys(viAssistant).sort();
  assert.deepEqual(Object.keys(enAssistant).sort(), viKeys);
  assert.ok(viKeys.length >= 15);
  for (const [loc, obj] of [
    ['vi', viAssistant],
    ['en', enAssistant],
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
  // Overlay drawer (< 1680px) uses native modal <dialog> in Top Layer; push layout starts at 1680px (DOS/Rate#6925, DOS/Rate#6950).
  assert.match(
    cssSrc,
    /@media \(min-width: 1680px\)\s*\{\s*\.panel\s*\{[^}]*z-index:\s*1040;[^}]*width:\s*var\(--rate-assistant-width,\s*380px\);/
  );
  assert.match(
    cssSrc,
    /dialog\.dialog\[open\]\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/
  );
  assert.match(
    cssSrc,
    /dialog\.dialog:modal\s*\{[^}]*overscroll-behavior:\s*contain;/
  );
  assert.match(
    cssSrc,
    /dialog\.dialog::backdrop\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*contain;/
  );
  assert.match(
    cssSrc,
    /@media \(min-width: 1024px\)\s*\{\s*dialog\.dialog::backdrop\s*\{[^}]*background-color:\s*rgba\(0,\s*0,\s*0,\s*0\.22\);/
  );
  assert.doesNotMatch(
    cssSrc,
    /@media \(min-width: 1024px\)\s*\{\s*\.panel\s*\{/
  );
  assert.doesNotMatch(
    cssSrc,
    /(?:^|[\s,{])(?:html|body)\s*\{[^}]*(?:overflow:\s*hidden|position:\s*fixed)/m
  );
  assert.doesNotMatch(cssSrc, /\.backdrop\s*\{/);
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
  // Both guest-quota Sign in links and inline markdown links must close the
  // overlay drawer on soft nav so destination pages are not trapped behind inertOutside (DOS/Rate#6925).
  assert.match(
    sidebarSrc,
    /data-testid="assistant-guest-quota"[\s\S]*?<IntentLink[^>]*href=\{loginHref\}[^>]*onClick=\{closeSidebarOnMobileNav\}/
  );
  assert.match(
    sidebarSrc,
    /data-testid="assistant-guest-global-quota"[\s\S]*?<IntentLink[^>]*href=\{loginHref\}[^>]*onClick=\{closeSidebarOnMobileNav\}/
  );
  assert.match(
    sidebarSrc,
    /<AssistantMarkdown[\s\S]*?onNavigate=\{closeSidebarOnMobileNav\}/
  );
  const markdownSrc = readFileSync(
    join(assistantDir, 'assistant-markdown.tsx'),
    'utf8'
  );
  assert.match(markdownSrc, /<IntentLink[\s\S]*?onClick=\{onNavigate\}/);
  // Overlay drawer (< 1680px) uses native modal <dialog> with showModal(), closedby="any",
  // Safari pointer fallback, and onCancel Escape-first dismissal (no manual focus trap or inertOutside; DOS/Rate#6950).
  assert.doesNotMatch(sidebarSrc, /\binertOutside\b/);
  assert.doesNotMatch(sidebarSrc, /\btabbableIn\b/);
  assert.doesNotMatch(sidebarSrc, /\bwrapFocusTarget\b/);
  assert.doesNotMatch(sidebarSrc, /role=(?:\{|")dialog/);
  assert.doesNotMatch(sidebarSrc, /aria-modal/);
  assert.doesNotMatch(sidebarSrc, /data-testid="assistant-backdrop"/);
  assert.match(sidebarSrc, /dialog\.showModal\(\)/);
  assert.match(sidebarSrc, /closedby:\s*'any'/);
  assert.match(sidebarSrc, /!supportsNativeDialogClosedBy\(\)/);
  assert.match(sidebarSrc, /isPointerOutsideDialog\(event,\s*dialog\)/);
  assert.match(sidebarSrc, /dialog\.returnValue = ''/);
  assert.match(sidebarSrc, /onCancel=\{handleDialogCancel\}/);
  assert.match(sidebarSrc, /data-layout="push"/);
  assert.doesNotMatch(sidebarSrc, /role="complementary"/);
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
    /const handleClose = useCallback\(\(\) => \{\s*if \(closingRef\.current\) return;\s*closingRef\.current = true;\s*safeCloseNativeModalDialog\(dialogRef\.current\);\s*abortActiveStreamAndInterrupt\(\);\s*onClose\(\);\s*\}/
  );
  assert.match(
    sidebarSrc,
    /return \(\) => \{\s*abortActiveStreamAndInterrupt\(\);\s*restoreTriggerFocus\(previousFocusRef\.current\);\s*\};/
  );
  // Capture previousFocusRef before showModal() runs, guard Strict Mode stale close events,
  // and keep Safari backdrop light-dismiss aligned with inline overlay dismissal order.
  const focusOriginIdx = sidebarSrc.indexOf('previousFocusRef.current =');
  const showModalIdx = sidebarSrc.indexOf('dialog.showModal()');
  assert.ok(
    focusOriginIdx !== -1 &&
      showModalIdx !== -1 &&
      focusOriginIdx < showModalIdx,
    'previousFocusRef must be captured in an effect declared before dialog.showModal()'
  );
  assert.match(
    sidebarSrc,
    /const onNativeClose = \(\) => \{\s*if \(dialog\.open\) return;/
  );
  assert.match(
    sidebarSrc,
    /if \(shouldClose && !handleDismissInlineOverlayRef\.current\(\)\) \{\s*safeCloseNativeModalDialog\(dialog\);\s*\}/
  );
  assert.match(
    sidebarSrc,
    /const handleStop = useCallback\(\(\) => \{\s*abortActiveStreamAndInterrupt\(\);/
  );
  assert.match(
    sidebarSrc,
    /const handleNewChat = useCallback\(\(\) => \{\s*abortActiveStreamAndInterrupt\(\);[\s\S]*?persistSessionId\(null\);/
  );

  // Because push layout starts at 1680px (DOS/Rate#6925), neither _product.scss
  // nor _custom.scss should retain dead < 1600px assistant-open compaction rules.
  const productScssSrc = readFileSync(
    join(webSrcDir, 'app/style/scss/_product.scss'),
    'utf8'
  );
  const customScssSrc = readFileSync(
    join(webSrcDir, 'app/style/scss/_custom.scss'),
    'utf8'
  );
  assert.doesNotMatch(productScssSrc, /data-rate-assistant-open/);
  assert.doesNotMatch(customScssSrc, /data-rate-assistant-open/);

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
  testOverlayVsPushBreakpoint6925();
  testOverlayNativeDialog6950();
  testPushEscapeAndScrollDeps6964();
  testRetryButtonOnTransientNotices7007();
  testPageContextExtractionAndQuickPrompts();
  testSafeMarkdownAndLinkSanitizer();
  testSseParserAndErrorClassifier();
  testSidebarSsrAndStaticGuards();
  await testCitationInlineActionChips();
  await testStaleSessionAutoRecovery();
  await testDraftPreservationAndOrphanBubbleCleanup();
  await testStreamInterruptOnStopNewChatCloseAndUnmount();
  console.log('✅ assistant sidebar suite passed');
}

async function testCitationInlineActionChips(): Promise<void> {
  // 1. Extract canonical catalog item citations from Markdown links & bare rate.vn URLs
  // while rejecting code blocks, external domains, non-catalog paths, and prototype keys.
  const sampleMarkdown = [
    'Gợi ý 2 flagship đáng mua nhất hiện nay:',
    '- [**Apple iPhone 16 Pro Max 256GB**](https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb) - giá đáy 29.990.000 ₫ (★ 4.8/5)',
    '- Xem thêm tại https://rate.vn/vi/smartphones/samsung-galaxy-s24-ultra-256gb.',
    '- Laptop tham khảo: [MacBook Air M3](https://www.rate.vn/en/laptops/apple-macbook-air-13-m3-16gb-256gb)',
    '- Không phải sản phẩm: [Bảng deal](https://rate.vn/deals), [So sánh](https://rate.vn/compare/a-vs-b), [Shopee](https://shopee.vn/smartphones/fake-slug), [Proto](https://rate.vn/smartphones/__proto__)',
    '```md',
    '[Code Block Link](https://rate.vn/smartphones/should-not-extract)',
    '```',
    '`https://rate.vn/smartphones/inline-code-ignored`',
  ].join('\n');

  const cited = extractAssistantCitedCatalogItems(sampleMarkdown);
  assert.equal(cited.length, 3);
  assert.deepEqual(
    cited.map((item) => ({
      slug: item.slug,
      name: item.name,
      categorySlug: item.categorySlug,
      href: item.href,
    })),
    [
      {
        slug: 'apple-iphone-16-pro-max-256gb',
        name: 'Apple iPhone 16 Pro Max 256GB',
        categorySlug: 'smartphones',
        href: '/smartphones/apple-iphone-16-pro-max-256gb',
      },
      {
        slug: 'samsung-galaxy-s24-ultra-256gb',
        name: 'Samsung Galaxy S24 Ultra 256GB',
        categorySlug: 'smartphones',
        href: '/smartphones/samsung-galaxy-s24-ultra-256gb',
      },
      {
        slug: 'apple-macbook-air-13-m3-16gb-256gb',
        name: 'MacBook Air M3',
        categorySlug: 'laptops',
        href: '/laptops/apple-macbook-air-13-m3-16gb-256gb',
      },
    ]
  );

  // Preserves clean `?v=` variant query parameters on Item URLs, keeps distinct variants
  // of the same Item separate, and formats compare pins as `slug@variantKey`.
  const variantCited = extractAssistantCitedCatalogItems(
    'Xem bản 512GB tại [iPhone 17 Pro 512GB](https://rate.vn/smartphones/iphone-17-pro?v=512GB) hoặc [iPhone 17 Pro 256GB](https://rate.vn/smartphones/iphone-17-pro?v=256GB)'
  );
  assert.equal(variantCited.length, 2);
  assert.equal(variantCited[0]?.variantKey, '512gb');
  assert.equal(variantCited[0]?.href, '/smartphones/iphone-17-pro?v=512gb');
  assert.equal(
    getAssistantCitationCompareSlug(variantCited[0]!),
    'iphone-17-pro@512gb'
  );
  assert.equal(variantCited[1]?.variantKey, '256gb');
  assert.equal(
    getAssistantCitationCompareSlug(variantCited[1]!),
    'iphone-17-pro@256gb'
  );
  // Two variants of the same Item must NOT emit a self-versus link, while a pinned
  // variant paired with another Item preserves `slug@variantKey` in `/compare?cat=...&slugs=...`.
  assert.equal(resolveAssistantCitedVersusHref(variantCited), null);
  const pinnedVersus = resolveAssistantCitedVersusHref([
    variantCited[0]!,
    cited[1]!,
  ]);
  assert.ok(pinnedVersus);
  assert.equal(pinnedVersus.slugA, 'iphone-17-pro@512gb');
  assert.equal(pinnedVersus.slugB, 'samsung-galaxy-s24-ultra-256gb');
  assert.equal(
    pinnedVersus.href,
    '/compare?cat=smartphones&slugs=iphone-17-pro%40512gb%2Csamsung-galaxy-s24-ultra-256gb'
  );

  // Deduplicates when bare URL appears before a labeled Markdown link and upgrades display name.
  const upgraded = extractAssistantCitedCatalogItems(
    'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb và [iPhone 16 Pro Max Chính hãng](https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb)'
  );
  assert.equal(upgraded.length, 1);
  assert.equal(upgraded[0]?.name, 'iPhone 16 Pro Max Chính hãng');

  // 2. 1v1 versus target resolves first same-category pair in canonical sorted order.
  const versus = resolveAssistantCitedVersusHref(cited);
  assert.ok(versus);
  assert.equal(versus.categorySlug, 'smartphones');
  assert.equal(
    versus.href,
    '/compare/apple-iphone-16-pro-max-256gb-vs-samsung-galaxy-s24-ultra-256gb'
  );

  // Cross-category pair (1 smartphone + 1 laptop) must NOT emit a 1v1 versus link.
  assert.equal(resolveAssistantCitedVersusHref([cited[0]!, cited[2]!]), null);

  // Slugs containing `-vs-` safely fall back to `/compare?cat=...&slugs=...`.
  const dashVsFallback = resolveAssistantCitedVersusHref([
    {
      slug: 'special-vs-edition-phone',
      name: 'Special Edition',
      categorySlug: 'smartphones',
      categoryPath: '/smartphones',
      href: '/smartphones/special-vs-edition-phone',
    },
    cited[0]!,
  ]);
  assert.ok(dashVsFallback);
  assert.equal(
    dashVsFallback.href,
    '/compare?cat=smartphones&slugs=special-vs-edition-phone%2Capple-iphone-16-pro-max-256gb'
  );

  // Non-retail place and organization categories are excluded from Watch Price eligibility.
  assert.equal(isAssistantWatchPriceEligible(cited[0]!), true);
  assert.equal(
    isAssistantWatchPriceEligible({
      slug: 'pizza-4ps-ben-thanh',
      name: 'Pizza 4Ps',
      categorySlug: 'restaurants',
      categoryPath: '/restaurants',
      href: '/restaurants/pizza-4ps-ben-thanh',
    }),
    false
  );
  assert.equal(
    isAssistantWatchPriceEligible({
      slug: 'vietcombank',
      name: 'Vietcombank',
      categorySlug: 'banks',
      categoryPath: '/banks',
      href: '/banks/vietcombank',
    }),
    false
  );

  // 3. Compare tray & Watchlist store toggle wiring with mocked window.localStorage and live-price fetch.
  const prevWindow = (globalThis as { window?: unknown }).window;
  const storageMap = new Map<string, string>();
  const mockLocalStorage = {
    getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
    setItem: (k: string, v: string) => {
      storageMap.set(k, String(v));
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
    clear: () => {
      storageMap.clear();
    },
  };
  (globalThis as { window?: unknown }).window = {
    localStorage: mockLocalStorage,
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const fetchedUrls: string[] = [];
  const mockWatchFetch: typeof fetch = async (input) => {
    const url = String(input);
    fetchedUrls.push(url);
    if (url.includes('/products/apple-iphone-16-pro-max-256gb')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            product: {
              slug: 'apple-iphone-16-pro-max-256gb',
              name: 'Apple iPhone 16 Pro Max 256GB',
              display_name: 'Apple iPhone 16 Pro Max 256GB',
              brand: 'Apple',
              min_price: 29_990_000,
              rating_score_5: 4.8,
              positive_review_count: 42,
              metadata: { category_slug: 'smartphones' },
            },
            expert_score_origin: 'external_expert',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/products/sony-wf-1000xm5')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            product: {
              slug: 'sony-wf-1000xm5',
              name: 'Sony WF-1000XM5',
              brand: 'Sony',
              min_price: 4_490_000,
              metadata: { category_slug: 'earbuds' },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/products/vcb-12m-online')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            product: {
              slug: 'vcb-12m-online',
              name: 'Vietcombank 12M Online',
              brand: 'Vietcombank',
              min_price: 4.7,
              metadata: { category_slug: 'bank-savings', currency: 'PCT' },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/products/iphone-17-pro') && url.includes('v=512gb')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            selected_variant: '512gb',
            product: {
              slug: 'iphone-17-pro-512gb',
              name: 'Apple iPhone 17 Pro 512GB',
              brand: 'Apple',
              min_price: 34_990_000,
              metadata: { category_slug: 'smartphones' },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/products/iphone-17-pro') && url.includes('v=99tb')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            selected_variant: '256gb',
            product: {
              slug: 'iphone-17-pro-256gb',
              name: 'Apple iPhone 17 Pro 256GB',
              brand: 'Apple',
              min_price: 29_990_000,
              metadata: { category_slug: 'smartphones' },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (
      url.includes('/products/iphone-17-pro') &&
      url.includes('v=retired-legacy')
    ) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            product: {
              slug: 'iphone-17-pro-256gb',
              name: 'Apple iPhone 17 Pro 256GB',
              brand: 'Apple',
              min_price: 29_990_000,
              metadata: { category_slug: 'smartphones' },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/products/galaxy-s25') && url.includes('v=ultra-1tb')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            selected_variant: 'ultra-1tb',
            product: {
              slug: 'samsung-galaxy-s25-ultra-1tb',
              name: 'Samsung Galaxy S25 Ultra 1TB',
              brand: 'Samsung',
              min_price: 39_990_000,
              metadata: { category_slug: 'smartphones' },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/products/large-history-laptop')) {
      const denseHistoryPoints = Array.from({ length: 1_100 }, (_, idx) => ({
        id: idx + 1,
        product_id: `offer-lenovo-${(idx % 5) + 1}`,
        merchant_name: ' Official Flagship Store Vietnam ',
        platform: 'shopee',
        is_official: true,
        price: 25_990_000 + (idx % 7) * 200_000,
        price_original: 29_990_000,
        recorded_at: new Date(
          Date.UTC(2026, 10, 1) + idx * 3_600_000
        ).toISOString(),
        source: 'scheduled-price-history-crawler-snapshot',
      }));
      const largeBody = JSON.stringify({
        ok: true,
        data: {
          product: {
            slug: 'large-history-laptop',
            name: 'Lenovo Legion Slim 5 16AHP9',
            brand: 'Lenovo',
            min_price: 25_990_000,
            metadata: { category_slug: 'laptops' },
          },
          priceHistory: {
            currentMinPrice: 25_990_000,
            points: denseHistoryPoints,
          },
        },
      });
      assert.ok(
        largeBody.length > 250_000,
        `Expected >250KB payload, got ${largeBody.length}`
      );
      return new Response(largeBody, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/products/coming-soon-phone')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            product: {
              slug: 'coming-soon-phone',
              name: 'Coming Soon Phone',
              brand: 'TestBrand',
              min_price: 0,
              metadata: { category_slug: 'smartphones' },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/products/stale-min-fresh-higher-phone')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            product: {
              slug: 'stale-min-fresh-higher-phone',
              name: 'Stale Min Fresh Higher Phone',
              brand: 'TestBrand',
              min_price: 19_990_000,
              metadata: { category_slug: 'smartphones' },
            },
            priceHistory: {
              currentMinPrice: 24_990_000,
              points: [],
            },
            offers: [
              {
                price_current: 19_990_000,
                availability: 'in_stock',
                platform: 'shopee',
                observed_at: '2025-01-01T00:00:00.000Z',
              },
              {
                price_current: 24_990_000,
                availability: 'in_stock',
                platform: 'tgdd',
                observed_at: new Date().toISOString(),
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/products/all-stale-listings-phone')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            product: {
              slug: 'all-stale-listings-phone',
              name: 'All Stale Listings Phone',
              brand: 'TestBrand',
              min_price: 19_990_000,
              metadata: { category_slug: 'smartphones' },
            },
            priceHistory: {
              currentMinPrice: null,
              points: [],
            },
            offers: [
              {
                price_current: 19_990_000,
                availability: 'in_stock',
                platform: 'shopee',
                observed_at: '2025-01-01T00:00:00.000Z',
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/products/offers-only-freshness-phone')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            product: {
              slug: 'offers-only-freshness-phone',
              name: 'Offers Only Freshness Phone',
              brand: 'TestBrand',
              min_price: 18_490_000,
              metadata: { category_slug: 'smartphones' },
            },
            offers: [
              {
                price_current: 18_490_000,
                availability: 'in_stock',
                platform: 'lazada',
                observed_at: '2025-01-01T00:00:00.000Z',
              },
              {
                price_current: 23_490_000,
                availability: 'in_stock',
                platform: 'cellphones',
                observed_at: new Date().toISOString(),
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ ok: false, error: 'Not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    clearCompareTray();
    mockLocalStorage.clear();

    const addCmp = toggleAssistantCitedCompareItem(cited[0]!);
    assert.deepEqual(addCmp, { added: true, limitReached: false });
    assert.equal(getCompareTray().length, 1);
    assert.equal(getCompareTray()[0]?.slug, 'apple-iphone-16-pro-max-256gb');

    // Fill tray to 4 items and verify 5th item triggers limitReached: true
    for (const extraSlug of ['phone-2', 'phone-3', 'phone-4']) {
      toggleAssistantCitedCompareItem({
        slug: extraSlug,
        name: extraSlug,
        categorySlug: 'smartphones',
        categoryPath: '/smartphones',
        href: `/smartphones/${extraSlug}`,
      });
    }
    assert.equal(getCompareTray().length, 4);
    const fifthCmp = toggleAssistantCitedCompareItem({
      slug: 'phone-5',
      name: 'Phone 5',
      categorySlug: 'smartphones',
      categoryPath: '/smartphones',
      href: '/smartphones/phone-5',
    });
    assert.deepEqual(fifthCmp, { added: false, limitReached: true });

    // Toggling an already-selected item removes it cleanly
    const removeCmp = toggleAssistantCitedCompareItem(cited[0]!);
    assert.deepEqual(removeCmp, { added: false, limitReached: false });
    assert.equal(getCompareTray().length, 3);

    // Variant citation `?v=512gb` stores `iphone-17-pro@512gb` in the compare tray
    const addPinnedCmp = toggleAssistantCitedCompareItem(variantCited[0]!);
    assert.deepEqual(addPinnedCmp, { added: true, limitReached: false });
    assert.equal(
      getCompareTray().some((entry) => entry.slug === 'iphone-17-pro@512gb'),
      true
    );
    const removePinnedCmp = toggleAssistantCitedCompareItem(variantCited[0]!);
    assert.deepEqual(removePinnedCmp, { added: false, limitReached: false });

    // Watchlist toggle fetches live min_price (29,990,000 VND) and computes real -5% target (28,500,000 VND)
    const watchOn = await toggleAssistantCitedWatchlistItem(cited[0]!, {
      fetchImpl: mockWatchFetch,
      locale: 'vi',
    });
    assert.deepEqual(watchOn, {
      watched: true,
      resolvedSlug: 'apple-iphone-16-pro-max-256gb',
    });
    assert.equal(getWatchlist().length, 1);
    const iphoneWatch = getWatchlist()[0]!;
    assert.equal(iphoneWatch.currency, 'VND');
    assert.equal(iphoneWatch.brand, 'Apple');
    assert.equal(iphoneWatch.priceWhenAdded, 29_990_000);
    assert.equal(iphoneWatch.targetPrice, 28_500_000);
    assert.ok(iphoneWatch.targetPrice < iphoneWatch.priceWhenAdded);

    // Sub-10M VND earbuds compute target below 4,490,000 VND (never bogus 10,000,000 VND!)
    const earbudsWatch = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'sony-wf-1000xm5',
        name: 'Sony WF-1000XM5',
        categorySlug: 'earbuds',
        categoryPath: '/earbuds',
        href: '/earbuds/sony-wf-1000xm5',
      },
      { fetchImpl: mockWatchFetch, locale: 'en' }
    );
    assert.deepEqual(earbudsWatch, {
      watched: true,
      resolvedSlug: 'sony-wf-1000xm5',
    });
    const savedEarbuds = getWatchlist().find(
      (w) => w.slug === 'sony-wf-1000xm5'
    )!;
    assert.equal(savedEarbuds.priceWhenAdded, 4_490_000);
    assert.equal(savedEarbuds.targetPrice, 4_300_000);
    assert.ok(savedEarbuds.targetPrice < savedEarbuds.priceWhenAdded);

    // bank-savings uses PCT currency and real 4.7 -> 4.47 target
    const savingsWatch = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'vcb-12m-online',
        name: 'Vietcombank 12M',
        categorySlug: 'bank-savings',
        categoryPath: '/bank-savings',
        href: '/bank-savings/vcb-12m-online',
      },
      { fetchImpl: mockWatchFetch, locale: 'vi' }
    );
    assert.deepEqual(savingsWatch, {
      watched: true,
      resolvedSlug: 'vcb-12m-online',
    });
    const savedSavings = getWatchlist().find(
      (w) => w.slug === 'vcb-12m-online'
    )!;
    assert.equal(savedSavings.currency, 'PCT');
    assert.equal(savedSavings.priceWhenAdded, 4.7);
    assert.equal(savedSavings.targetPrice, 4.47);

    // Variant citation `?v=512gb` forwards `&v=512gb` AND persists the resolved variant slug
    // (`iphone-17-pro-512gb`), never the unpinned Item slug (`iphone-17-pro`).
    assert.equal(
      getAssistantCitationWatchKey(variantCited[0]!),
      'iphone-17-pro?v=512gb'
    );
    const variantWatch = await toggleAssistantCitedWatchlistItem(
      variantCited[0]!,
      {
        fetchImpl: mockWatchFetch,
        locale: 'vi',
      }
    );
    assert.deepEqual(variantWatch, {
      watched: true,
      resolvedSlug: 'iphone-17-pro-512gb',
    });
    assert.ok(
      fetchedUrls.some((u) => u.includes('iphone-17-pro?locale=vi&v=512gb'))
    );
    assert.equal(
      getWatchlist().some((w) => w.slug === 'iphone-17-pro-512gb'),
      true
    );
    assert.equal(
      getWatchlist().some((w) => w.slug === 'iphone-17-pro'),
      false
    );

    // Toggling the same variant citation removes `iphone-17-pro-512gb` synchronously without network fetch,
    // and re-watching restores `iphone-17-pro-512gb`.
    const fetchedBeforeVariantUnwatch = fetchedUrls.length;
    const variantUnwatch = await toggleAssistantCitedWatchlistItem(
      variantCited[0]!,
      { fetchImpl: mockWatchFetch, locale: 'vi' }
    );
    assert.deepEqual(variantUnwatch, {
      watched: false,
      resolvedSlug: 'iphone-17-pro-512gb',
    });
    assert.equal(fetchedUrls.length, fetchedBeforeVariantUnwatch);
    assert.equal(
      getWatchlist().some((w) => w.slug === 'iphone-17-pro-512gb'),
      false
    );
    await toggleAssistantCitedWatchlistItem(variantCited[0]!, {
      fetchImpl: mockWatchFetch,
      locale: 'vi',
    });

    // Brand-prefixed API variant slug (`galaxy-s25?v=ultra-1tb` -> `samsung-galaxy-s25-ultra-1tb`)
    // saves the API variant slug and toggles off cleanly with `knownResolvedSlug`.
    const customPrefixCitation = {
      slug: 'galaxy-s25',
      name: 'Galaxy S25 Ultra 1TB',
      categorySlug: 'smartphones' as const,
      categoryPath: '/smartphones',
      href: '/smartphones/galaxy-s25?v=ultra-1tb',
      variantKey: 'ultra-1tb',
    };
    const customPrefixWatch = await toggleAssistantCitedWatchlistItem(
      customPrefixCitation,
      { fetchImpl: mockWatchFetch, locale: 'en' }
    );
    assert.deepEqual(customPrefixWatch, {
      watched: true,
      resolvedSlug: 'samsung-galaxy-s25-ultra-1tb',
    });

    // When a citation alias resolves to an ALREADY-watched slug (without `knownResolvedSlug`),
    // preserve the existing watchlist entry and its custom target price rather than deleting it (DOS/Rate#4220).
    const existingEntry = getWatchlist().find(
      (w) => w.slug === 'samsung-galaxy-s25-ultra-1tb'
    )!;
    assert.ok(existingEntry);
    assert.equal(
      saveAssistantCustomWatchlistTarget(
        {
          slug: 'samsung-galaxy-s25-ultra-1tb',
          citationKey: 'galaxy-s25?v=ultra-1tb',
          name: existingEntry.name,
          brand: existingEntry.brand,
          categoryPath: existingEntry.categoryPath,
          thumbnail: existingEntry.thumbnail,
          currency: 'VND',
        },
        '35000000'
      ),
      true
    );
    const aliasDiscoveryWatch = await toggleAssistantCitedWatchlistItem(
      customPrefixCitation,
      { fetchImpl: mockWatchFetch, locale: 'en' }
    );
    assert.deepEqual(aliasDiscoveryWatch, {
      watched: true,
      resolvedSlug: 'samsung-galaxy-s25-ultra-1tb',
    });
    const preservedEntry = getWatchlist().find(
      (w) => w.slug === 'samsung-galaxy-s25-ultra-1tb'
    );
    assert.ok(preservedEntry);
    assert.equal(preservedEntry.targetPrice, 35_000_000);

    // Explicit unwatch with `knownResolvedSlug` still removes it synchronously without network fetch.
    const fetchedBeforePrefixUnwatch = fetchedUrls.length;
    const customPrefixUnwatch = await toggleAssistantCitedWatchlistItem(
      customPrefixCitation,
      {
        fetchImpl: mockWatchFetch,
        locale: 'en',
        knownResolvedSlug: customPrefixWatch.resolvedSlug,
      }
    );
    assert.deepEqual(customPrefixUnwatch, {
      watched: false,
      resolvedSlug: 'samsung-galaxy-s25-ultra-1tb',
    });
    assert.equal(fetchedUrls.length, fetchedBeforePrefixUnwatch);

    // Unknown/retired `?v=` variant key where HTTP 200 falls back to the default variant
    // (`selected_variant: '256gb'` or legacy non-matching slug) MUST NEVER create a watch
    // for the default variant (DOS/Rate#4220).
    const countBeforeUnknownVariant = getWatchlist().length;
    const unknownVariantRes = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'iphone-17-pro',
        name: 'iPhone 17 Pro 99TB',
        categorySlug: 'smartphones',
        categoryPath: '/smartphones',
        href: '/smartphones/iphone-17-pro?v=99tb',
        variantKey: '99tb',
      },
      { fetchImpl: mockWatchFetch, locale: 'vi' }
    );
    assert.deepEqual(unknownVariantRes, { watched: false });
    assert.equal(getWatchlist().length, countBeforeUnknownVariant);
    assert.equal(
      getWatchlist().some((w) => w.slug === 'iphone-17-pro-256gb'),
      false
    );

    const retiredLegacyVariantRes = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'iphone-17-pro',
        name: 'iPhone 17 Pro Retired',
        categorySlug: 'smartphones',
        categoryPath: '/smartphones',
        href: '/smartphones/iphone-17-pro?v=retired-legacy',
        variantKey: 'retired-legacy',
      },
      { fetchImpl: mockWatchFetch, locale: 'vi' }
    );
    assert.deepEqual(retiredLegacyVariantRes, { watched: false });
    assert.equal(getWatchlist().length, countBeforeUnknownVariant);

    const missingVariant404Res = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'iphone-17-pro',
        name: 'iPhone 17 Pro 404 Variant',
        categorySlug: 'smartphones',
        categoryPath: '/smartphones',
        href: '/smartphones/iphone-17-pro?v=99tb',
        variantKey: '99tb',
      },
      {
        fetchImpl: async () => new Response('Not Found', { status: 404 }),
        locale: 'vi',
      }
    );
    assert.deepEqual(missingVariant404Res, { watched: false });
    assert.equal(getWatchlist().length, countBeforeUnknownVariant);

    // >250KB product detail JSON (with 1,000+ history points) parses cleanly and computes live -5% target
    const largeHistoryWatch = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'large-history-laptop',
        name: 'Lenovo Legion Slim 5',
        categorySlug: 'laptops',
        categoryPath: '/laptops',
        href: '/laptops/large-history-laptop',
      },
      { fetchImpl: mockWatchFetch, locale: 'vi' }
    );
    assert.deepEqual(largeHistoryWatch, {
      watched: true,
      resolvedSlug: 'large-history-laptop',
    });
    const savedLargeLaptop = getWatchlist().find(
      (w) => w.slug === 'large-history-laptop'
    )!;
    assert.equal(savedLargeLaptop.priceWhenAdded, 25_990_000);
    assert.ok(savedLargeLaptop.targetPrice < savedLargeLaptop.priceWhenAdded);

    // Stale `product.min_price` (19.99M) is ignored when `priceHistory.currentMinPrice`
    // reflects the lowest current fresh listing (24.99M), and `offers` fallback filters
    // out stale `observed_at` timestamps via `isOfferCurrent`.
    const staleMinFreshHigherWatch = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'stale-min-fresh-higher-phone',
        name: 'Stale Min Fresh Higher Phone',
        categorySlug: 'smartphones',
        categoryPath: '/smartphones',
        href: '/smartphones/stale-min-fresh-higher-phone',
      },
      { fetchImpl: mockWatchFetch, locale: 'vi' }
    );
    assert.deepEqual(staleMinFreshHigherWatch, {
      watched: true,
      resolvedSlug: 'stale-min-fresh-higher-phone',
    });
    const savedStaleMinPhone = getWatchlist().find(
      (w) => w.slug === 'stale-min-fresh-higher-phone'
    )!;
    assert.equal(savedStaleMinPhone.priceWhenAdded, 24_990_000);
    assert.ok(savedStaleMinPhone.targetPrice > 19_990_000);

    const offersOnlyFreshWatch = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'offers-only-freshness-phone',
        name: 'Offers Only Freshness Phone',
        categorySlug: 'smartphones',
        categoryPath: '/smartphones',
        href: '/smartphones/offers-only-freshness-phone',
      },
      { fetchImpl: mockWatchFetch, locale: 'vi' }
    );
    assert.deepEqual(offersOnlyFreshWatch, {
      watched: true,
      resolvedSlug: 'offers-only-freshness-phone',
    });
    const savedOffersOnlyPhone = getWatchlist().find(
      (w) => w.slug === 'offers-only-freshness-phone'
    )!;
    assert.equal(savedOffersOnlyPhone.priceWhenAdded, 23_490_000);

    // When ALL listings are stale (`priceHistory.currentMinPrice === null` and zero
    // current offers), stored `product.min_price` MUST NOT be used for an automatic target;
    // instead open the custom-target editor (`needsCustomTarget: true`).
    const countBeforeAllStale = getWatchlist().length;
    const allStaleRes = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'all-stale-listings-phone',
        name: 'All Stale Listings Phone',
        categorySlug: 'smartphones',
        categoryPath: '/smartphones',
        href: '/smartphones/all-stale-listings-phone',
      },
      { fetchImpl: mockWatchFetch, locale: 'en' }
    );
    assert.equal(allStaleRes.watched, false);
    assert.equal(allStaleRes.needsCustomTarget, true);
    assert.equal(getWatchlist().length, countBeforeAllStale);

    // Missing live price (`min_price: 0` or `404`) NEVER writes bogus `10,000,000` default;
    // instead returns `needsCustomTarget: true` with draft metadata for inline target popover.
    const countBeforeUnpriced = getWatchlist().length;
    const unpricedRes = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'coming-soon-phone',
        name: 'Coming Soon Phone',
        categorySlug: 'smartphones',
        categoryPath: '/smartphones',
        href: '/smartphones/coming-soon-phone',
      },
      { fetchImpl: mockWatchFetch, locale: 'en' }
    );
    assert.equal(unpricedRes.watched, false);
    assert.equal(unpricedRes.needsCustomTarget, true);
    assert.ok(unpricedRes.draft);
    assert.equal(getWatchlist().length, countBeforeUnpriced);

    // Invalid custom targets (0, negative, < 10,000 VND, garbage) are rejected without saving
    assert.equal(
      saveAssistantCustomWatchlistTarget(unpricedRes.draft!, '0'),
      false
    );
    assert.equal(
      saveAssistantCustomWatchlistTarget(unpricedRes.draft!, '-50000'),
      false
    );
    assert.equal(
      saveAssistantCustomWatchlistTarget(unpricedRes.draft!, '500'),
      false
    );
    assert.equal(
      saveAssistantCustomWatchlistTarget(unpricedRes.draft!, 'not-a-price'),
      false
    );
    assert.equal(getWatchlist().length, countBeforeUnpriced);

    // Valid custom target saves exact user-specified targetPrice
    assert.equal(
      saveAssistantCustomWatchlistTarget(unpricedRes.draft!, '18500000'),
      true
    );
    const savedCustom = getWatchlist().find(
      (w) => w.slug === 'coming-soon-phone'
    )!;
    assert.equal(savedCustom.priceWhenAdded, 0);
    assert.equal(savedCustom.targetPrice, 18_500_000);

    // Non-retail place citation does not fetch or write to watchlist
    const fetchedBeforePlace = fetchedUrls.length;
    const placeRes = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'pizza-4ps-ben-thanh',
        name: 'Pizza 4Ps',
        categorySlug: 'restaurants',
        categoryPath: '/restaurants',
        href: '/restaurants/pizza-4ps-ben-thanh',
      },
      { fetchImpl: mockWatchFetch, locale: 'vi' }
    );
    assert.deepEqual(placeRes, { watched: false });
    assert.equal(fetchedUrls.length, fetchedBeforePlace);

    // Toggling an already-watched item removes it synchronously without network fetch
    const fetchedBeforeUnwatch = fetchedUrls.length;
    const unwatchCustom = await toggleAssistantCitedWatchlistItem(
      {
        slug: 'coming-soon-phone',
        name: 'Coming Soon Phone',
        categorySlug: 'smartphones',
        categoryPath: '/smartphones',
        href: '/smartphones/coming-soon-phone',
      },
      { fetchImpl: mockWatchFetch, locale: 'en' }
    );
    assert.deepEqual(unwatchCustom, {
      watched: false,
      resolvedSlug: 'coming-soon-phone',
    });
    assert.equal(fetchedUrls.length, fetchedBeforeUnwatch);
    assert.equal(
      getWatchlist().some((w) => w.slug === 'coming-soon-phone'),
      false
    );

    // 4. SSR render across vi, en, cs verifies action chips, active state, 1v1 link,
    // inline custom target popover, non-retail watch chip suppression, & WCAG 2.5.3 aria-labels.
    clearCompareTray();
    toggleAssistantCitedCompareItem(cited[0]!);

    const seededMessages: AssistantChatMessage[] = [
      {
        id: 'u1',
        role: 'user',
        content: 'So sánh iPhone 16 Pro Max và Galaxy S24 Ultra',
      },
      {
        id: 'a1',
        role: 'assistant',
        content: `${sampleMarkdown}\n- Quán ăn: [Pizza 4Ps Bến Thành](https://rate.vn/restaurants/pizza-4ps-ben-thanh)\n- Sắp mở bán: [Coming Soon Phone](https://rate.vn/smartphones/coming-soon-phone)`,
      },
    ];

    const expectedVersusLabels = {
      vi: 'So sánh 1v1',
      en: 'Compare 1v1',
    } as const;

    for (const locale of LOCALES) {
      const html = renderWithIntl(
        locale,
        React.createElement(AssistantSidebar, {
          onClose: () => {},
          initialContext: {
            pageType: 'home',
            pathname: '/',
            locale,
          },
          initialMessages: seededMessages,
          initialCustomWatchDraft: unpricedRes.draft!,
        })
      );
      assert.match(html, /data-testid="assistant-citation-actions"/);
      assert.match(html, /data-testid="assistant-citation-compare-btn"/);
      assert.match(html, /data-testid="assistant-citation-watch-btn"/);
      assert.match(html, /data-testid="assistant-citation-versus-link"/);
      assert.match(html, /data-testid="assistant-citation-target-popover"/);
      // 5 cited items total (3 retail products + 1 restaurant + 1 coming-soon phone),
      // but only the 4 retail items render `assistant-citation-watch-btn` (restaurant omits Watch Price).
      const compareBtnMatches =
        html.match(/data-testid="assistant-citation-compare-btn"/g) ?? [];
      const watchBtnMatches =
        html.match(/data-testid="assistant-citation-watch-btn"/g) ?? [];
      assert.equal(compareBtnMatches.length, 5);
      assert.equal(watchBtnMatches.length, 4);
      assert.match(
        html,
        /href="\/compare\/apple-iphone-16-pro-max-256gb-vs-samsung-galaxy-s24-ultra-256gb"/
      );
      assert.ok(
        html.includes(expectedVersusLabels[locale]),
        `Missing localized Compare 1v1 label for ${locale}`
      );
      // Selected state from compare tray + watched state from watchlist store + VND step="1"
      assert.match(html, /data-selected="true"/);
      assert.match(html, /data-watched="true"/);
      assert.match(html, /step="1"/);
      // WCAG 2.5.3: Compare 1v1 aria-label starts with exact visible label
      assert.ok(
        html.includes(
          `aria-label="${expectedVersusLabels[locale]}: Apple iPhone 16 Pro Max 256GB vs Samsung Galaxy S24 Ultra 256GB"`
        ),
        `WCAG 2.5.3 aria-label mismatch for ${locale}`
      );
    }

    // Verify variant-pinned citation (`?v=512gb`) reflects both pinned compare tray selection
    // (`iphone-17-pro@512gb`) AND watched state (`iphone-17-pro-512gb`), while PCT custom-target
    // input uses `step="0.01"` so decimal rates like `4.5` / `4.7` / `5` validate cleanly.
    toggleAssistantCitedCompareItem(variantCited[0]!);
    const variantAndPctHtml = renderWithIntl(
      'en',
      React.createElement(AssistantSidebar, {
        onClose: () => {},
        initialContext: {
          pageType: 'home',
          pathname: '/',
          locale: 'en',
        },
        initialMessages: [
          {
            id: 'a-var',
            role: 'assistant',
            content:
              '- Variant: [iPhone 17 Pro 512GB](https://rate.vn/smartphones/iphone-17-pro?v=512gb)\n- Savings: [Unpriced Bank Term](https://rate.vn/bank-savings/unpriced-bank-term)',
          },
        ],
        initialCustomWatchDraft: {
          slug: 'unpriced-bank-term',
          citationKey: 'unpriced-bank-term',
          name: 'Unpriced Bank Term',
          brand: 'TestBank',
          categoryPath: '/bank-savings',
          thumbnail: null,
          currency: 'PCT',
        },
      })
    );
    assert.match(
      variantAndPctHtml,
      /data-slug="iphone-17-pro"[\s\S]*?data-testid="assistant-citation-compare-btn"\s+data-selected="true"[\s\S]*?data-testid="assistant-citation-watch-btn"\s+data-watched="true"/
    );
    assert.match(variantAndPctHtml, /min="0\.01"/);
    assert.match(variantAndPctHtml, /step="0\.01"/);

    clearCompareTray();
    for (const w of getWatchlist()) {
      removeWatchlistItem(w.slug);
    }
    mockLocalStorage.clear();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
}

function testOverlayVsPushBreakpoint6925(): void {
  // Desktop 1440px (and anything < 1680px) must use overlay mode so the PDP
  // rating/cheapest-offers column and header search pill are never squeezed.
  assert.equal(ASSISTANT_DESKTOP_MIN_WIDTH_PX, 1680);
  assert.equal(ASSISTANT_DESKTOP_PUSH_QUERY, '(min-width: 1680px)');

  assert.equal(resolveAssistantLayoutMode(375), 'overlay');
  assert.equal(resolveAssistantLayoutMode(1024), 'overlay');
  assert.equal(resolveAssistantLayoutMode(1280), 'overlay');
  assert.equal(resolveAssistantLayoutMode(1440), 'overlay');
  assert.equal(resolveAssistantLayoutMode(1599), 'overlay');
  assert.equal(resolveAssistantLayoutMode(1679), 'overlay');
  assert.equal(resolveAssistantLayoutMode(1680), 'push');
  assert.equal(resolveAssistantLayoutMode(1920), 'push');
  assert.equal(resolveAssistantLayoutMode(2560), 'push');
  assert.equal(resolveAssistantLayoutMode(null), 'overlay');
  assert.equal(resolveAssistantLayoutMode(undefined), 'overlay');
  assert.equal(resolveAssistantLayoutMode(Number.NaN), 'overlay');
  assert.equal(resolveAssistantLayoutMode(Number.POSITIVE_INFINITY), 'overlay');

  // Verify applyAssistantViewportOffset leaves 1440px (overlay) unshifted and
  // only applies push padding + open attribute on ultra-wide (>= 1680px).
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

  const mode1440 = resolveAssistantLayoutMode(1440);
  applyAssistantViewportOffset(mode1440 === 'push', fakeRoot);
  assert.equal(props.get(ASSISTANT_WIDTH_CSS_VAR), '0px');
  assert.equal(attrs.has(ASSISTANT_OPEN_DATA_ATTR), false);

  const mode1920 = resolveAssistantLayoutMode(1920);
  applyAssistantViewportOffset(mode1920 === 'push', fakeRoot);
  assert.equal(
    props.get(ASSISTANT_WIDTH_CSS_VAR),
    `${ASSISTANT_DESKTOP_WIDTH_PX}px`
  );
  assert.equal(attrs.get(ASSISTANT_OPEN_DATA_ATTR), 'true');

  // Transitioning back from ultra-wide to 1440px clears push width and open attr.
  applyAssistantViewportOffset(mode1440 === 'push', fakeRoot);
  assert.equal(props.get(ASSISTANT_WIDTH_CSS_VAR), '0px');
  assert.equal(attrs.has(ASSISTANT_OPEN_DATA_ATTR), false);
}

function testOverlayNativeDialog6950(): void {
  // Escape-first dismissal order inside onCancel / push Escape handler:
  // inline intent preview -> custom watch draft -> close sidebar.
  assert.equal(
    resolveAssistantEscapeAction({
      intentPreviewOpen: true,
      hasCustomWatchDraft: true,
    }),
    'dismiss_intent_preview'
  );
  assert.equal(
    resolveAssistantEscapeAction({
      intentPreviewOpen: true,
      hasCustomWatchDraft: false,
    }),
    'dismiss_intent_preview'
  );
  assert.equal(
    resolveAssistantEscapeAction({
      intentPreviewOpen: false,
      hasCustomWatchDraft: true,
    }),
    'dismiss_custom_watch'
  );
  assert.equal(
    resolveAssistantEscapeAction({
      intentPreviewOpen: false,
      hasCustomWatchDraft: false,
    }),
    'close_sidebar'
  );

  // Verify onCancel prevents default when dismissing inline overlays and leaves
  // sidebar closing to native <dialog> cancel->close when neither is open.
  const sidebarSrc = readFileSync(
    join(assistantDir, 'AssistantSidebar.tsx'),
    'utf8'
  );
  assert.match(
    sidebarSrc,
    /const handleDialogCancel = useCallback\(\s*\(event: SyntheticEvent<HTMLDialogElement>\) => \{\s*if \(handleDismissInlineOverlay\(\)\) \{\s*event\.preventDefault\(\);\s*\}\s*\}/
  );
  assert.match(
    sidebarSrc,
    /if \(!isDesktop\) return;\s*const onKeyDown = \(event: KeyboardEvent\) => \{\s*if \(event\.key !== 'Escape'\) return;/
  );
}

function testPushEscapeAndScrollDeps6964(): void {
  const sidebarSrc = readFileSync(
    join(assistantDir, 'AssistantSidebar.tsx'),
    'utf8'
  );

  // Push-mode Escape handler must bail out before preventDefault() or closing
  // when already defaultPrevented or when a modal <dialog> is open.
  assert.match(
    sidebarSrc,
    /if \(!isDesktop\) return;\s*const onKeyDown = \(event: KeyboardEvent\) => \{\s*if \(event\.key !== 'Escape'\) return;\s*if \(event\.defaultPrevented\) return;\s*try \{\s*if \(document\.querySelector\('dialog:modal'\)\) return;\s*\} catch \{[^}]*\}\s*event\.preventDefault\(\);\s*if \(!handleDismissInlineOverlay\(\)\) \{\s*handleClose\(\);\s*\}/
  );

  // Auto-scroll effect must include isDesktop so switching across 1680px
  // keeps the latest message scrolled into view.
  assert.match(
    sidebarSrc,
    /const el = bodyRef\.current;\s*if \(!el\) return;\s*try \{\s*el\.scrollTop = el\.scrollHeight;\s*\} catch \{[^}]*\}\s*\}, \[messages, streaming, notice, isDesktop\]\);/
  );
}

function testRetryButtonOnTransientNotices7007(): void {
  const retryableNotices: readonly AssistantNoticeKind[] = [
    'quota_unavailable',
    'restarting',
    'generic',
  ];
  const hardQuotaNotices: readonly AssistantNoticeKind[] = [
    'guest_quota',
    'guest_global_quota',
    'user_quota',
    'global_quota',
  ];
  const expectedLabels = { vi: 'Thử lại', en: 'Retry' } as const;
  const expectedNoticeTestIds: Record<AssistantNoticeKind, string> = {
    guest_quota: 'assistant-guest-quota',
    guest_global_quota: 'assistant-guest-global-quota',
    user_quota: 'assistant-user-quota',
    global_quota: 'assistant-global-quota',
    quota_unavailable: 'assistant-quota-unavailable',
    restarting: 'assistant-restarting',
    generic: 'assistant-error',
  };

  for (const notice of retryableNotices) {
    assert.equal(isRetryableAssistantNotice(notice, 'iPhone 16 Pro'), true);
    assert.equal(isRetryableAssistantNotice(notice, ''), false);
    assert.equal(isRetryableAssistantNotice(notice, '   \n\t  '), false);
  }
  for (const notice of hardQuotaNotices) {
    assert.equal(isRetryableAssistantNotice(notice, 'iPhone 16 Pro'), false);
    assert.equal(isRetryableAssistantNotice(notice, ''), false);
  }
  assert.equal(isRetryableAssistantNotice(null, 'iPhone 16 Pro'), false);

  for (const locale of LOCALES) {
    assert.equal(
      messagesForLocale(locale).rate.assistant.retry,
      expectedLabels[locale]
    );

    for (const notice of retryableNotices) {
      const withDraftHtml = renderWithIntl(
        locale,
        React.createElement(AssistantSidebar, {
          onClose: () => {},
          initialContext: {
            pageType: 'home',
            pathname: '/',
            locale,
          },
          initialNotice: notice,
          initialDraft: 'So sanh iPhone 16 va S25',
        })
      );
      assert.match(
        withDraftHtml,
        new RegExp(`data-testid="${expectedNoticeTestIds[notice]}"`)
      );
      assert.match(
        withDraftHtml,
        new RegExp(
          `data-testid="${expectedNoticeTestIds[notice]}"[\\s\\S]*?<button[^>]*type="button"[^>]*data-testid="assistant-retry-btn"[^>]*aria-disabled="false"[^>]*>${expectedLabels[locale]}</button>`
        )
      );

      const emptyDraftHtml = renderWithIntl(
        locale,
        React.createElement(AssistantSidebar, {
          onClose: () => {},
          initialContext: {
            pageType: 'home',
            pathname: '/',
            locale,
          },
          initialNotice: notice,
          initialDraft: '   ',
        })
      );
      assert.match(
        emptyDraftHtml,
        new RegExp(`data-testid="${expectedNoticeTestIds[notice]}"`)
      );
      assert.doesNotMatch(emptyDraftHtml, /data-testid="assistant-retry-btn"/);
    }

    for (const notice of hardQuotaNotices) {
      const hardQuotaHtml = renderWithIntl(
        locale,
        React.createElement(AssistantSidebar, {
          onClose: () => {},
          initialContext: {
            pageType: 'home',
            pathname: '/',
            locale,
          },
          initialNotice: notice,
          initialDraft: 'So sanh iPhone 16 va S25',
        })
      );
      assert.match(
        hardQuotaHtml,
        new RegExp(`data-testid="${expectedNoticeTestIds[notice]}"`)
      );
      assert.doesNotMatch(hardQuotaHtml, /data-testid="assistant-retry-btn"/);
    }
  }

  // Guard verification: click handler checks streaming, abortRef.current, and non-empty draft,
  // calls sendMessage(draft) synchronously without any auto-retry loop, and restores composer
  // focus with preventScroll so focus is not lost when the notice unmounts.
  const sidebarSrc = readFileSync(
    join(assistantDir, 'AssistantSidebar.tsx'),
    'utf8'
  );
  assert.match(
    sidebarSrc,
    /const handleRetryNotice = \(\) => \{\s*if \(streaming \|\| abortRef\.current !== null \|\| draft\.trim\(\)\.length === 0\) \{\s*return;\s*\}\s*void sendMessage\(draft\);\s*try \{\s*inputRef\.current\?\.focus\(\{ preventScroll: true \}\);\s*\} catch \{\s*\/\/ Ignore focus errors in headless environments\.\s*\}\s*\};/
  );
  assert.match(
    sidebarSrc,
    /data-testid="assistant-retry-btn"[\s\S]*?aria-disabled=\{streaming\}[\s\S]*?onClick=\{handleRetryNotice\}/
  );
  // Composer textarea must use readOnly + aria-disabled (never native disabled) while streaming
  // so focus restored by handleRetryNotice survives React's batched setStreaming(true) commit.
  const composerTextareaMatch = sidebarSrc.match(
    /<textarea[\s\S]*?ref=\{inputRef\}[\s\S]*?\/>/
  );
  assert.ok(
    composerTextareaMatch,
    'Expected composer textarea with ref={inputRef}'
  );
  const composerTextareaTag = composerTextareaMatch[0];
  assert.match(composerTextareaTag, /\breadOnly=\{streaming\}/);
  assert.match(composerTextareaTag, /\baria-disabled=\{streaming\}/);
  assert.doesNotMatch(composerTextareaTag, /(?<!-)disabled=\{streaming\}/);
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
