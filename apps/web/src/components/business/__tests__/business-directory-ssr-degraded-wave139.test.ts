import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import BusinessDirectorySsrFacade from '../BusinessDirectorySsrFacade';
import BusinessDirectoryView from '../BusinessDirectoryView';
import LazyBusinessDirectoryView, {
  createEmptyPendingDirectoryInteraction,
  detectDirectoryControlTestId,
  fallbackRetryDirectory,
  hasDirectoryQuerySearch,
  observeDirectoryFacadeInteraction,
  replayPendingDirectoryInteraction,
} from '../LazyBusinessDirectoryView';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const pagePath = join(webSrcDir, 'app/[locale]/businesses/page.tsx');
const facadePath = join(
  webSrcDir,
  'components/business/BusinessDirectorySsrFacade.tsx'
);
const lazyPath = join(
  webSrcDir,
  'components/business/LazyBusinessDirectoryView.tsx'
);
const viewPath = join(
  webSrcDir,
  'components/business/BusinessDirectoryView.tsx'
);

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const SAMPLE_BUSINESS: PublicBusinessProfile = {
  id: '11111111-1111-4111-8111-111111115258',
  slug: 'cellphones-com-vn',
  name: 'CellphoneS Vietnam',
  legal_name: 'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor'],
  country_code: 'VN',
  website_url: 'https://cellphones.com.vn',
  primary_domain: 'cellphones.com.vn',
  additional_domains: ['cellphones.vn'],
  logo_url: null,
  description: 'Authorized electronics retailer and warranty network.',
  verification_status: 'verified',
  domain_verified_at: '2026-12-01T00:00:00.000Z',
  verified_at: '2026-12-01T00:00:00.000Z',
  approved_listing_count: 14,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
};

const EXPECTED_COPY = {
  vi: {
    errorLabel:
      'Không thể tải danh sách doanh nghiệp lúc này. Vui lòng thử lại.',
    retryLabel: 'Thử lại',
    zeroSummary: 'Đang hiển thị 0 trên 0 doanh nghiệp đã xác minh',
    oneSummary: 'Đang hiển thị 1 trên 1 doanh nghiệp đã xác minh',
  },
  en: {
    errorLabel: 'Could not load businesses right now. Please try again.',
    retryLabel: 'Try again',
    zeroSummary: 'Showing 0 of 0 verified businesses',
    oneSummary: 'Showing 1 of 1 verified businesses',
  },
} as const;

function createMockWindow() {
  const listeners = new Map<string, Set<EventListener>>();
  const mockWindow = {
    location: { search: '' },
    addEventListener(type: string, listener: EventListener) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return { mockWindow, listeners };
}

describe('Business directory SSR degraded outage propagation (DOS/Rate#5258)', () => {
  const pageSrc = readFileSync(pagePath, 'utf8');
  const facadeSrc = readFileSync(facadePath, 'utf8');
  const lazySrc = readFileSync(lazyPath, 'utf8');
  const viewSrc = readFileSync(viewPath, 'utf8');

  it('extracts initialDegraded in businesses/page.tsx and passes it to both LazyBusinessDirectoryView and BusinessDirectorySsrFacade', () => {
    assert.match(
      pageSrc,
      /const\s+initialDegraded\s*=\s*directory\?\.degraded\s*===\s*true;/
    );

    const lazyIdx = pageSrc.indexOf('<LazyBusinessDirectoryView');
    const facadeIdx = pageSrc.indexOf('<BusinessDirectorySsrFacade');
    assert.ok(lazyIdx !== -1 && facadeIdx !== -1 && lazyIdx < facadeIdx);

    const lazyTagSegment = pageSrc.slice(lazyIdx, facadeIdx);
    const facadeTagSegment = pageSrc.slice(facadeIdx);
    assert.match(lazyTagSegment, /initialDegraded=\{initialDegraded\}/);
    assert.match(facadeTagSegment, /initialDegraded=\{initialDegraded\}/);

    // Preserves Next.js route invariants.
    assert.match(pageSrc, /export const dynamic\s*=\s*'force-dynamic';/);
    assert.doesNotMatch(pageSrc, /next\/dynamic/);
    const namedExports = [
      ...pageSrc.matchAll(
        /^export\s+(?:async\s+)?(?:const|function)\s+([A-Za-z0-9_]+)/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(namedExports.sort(), ['dynamic', 'generateMetadata']);
  });

  it('renders accessible outage alert + Retry and suppresses empty/0-of-0 state in BusinessDirectorySsrFacade for vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const expected = EXPECTED_COPY[locale];

      const degradedEmptyHtml = renderToStaticMarkup(
        React.createElement(BusinessDirectorySsrFacade, {
          locale,
          initialBusinesses: [],
          initialTotal: 0,
          initialDegraded: true,
        })
      );

      assert.ok(
        !degradedEmptyHtml.includes('\uFFFD'),
        `${locale}: zero mojibake`
      );
      assert.match(degradedEmptyHtml, /role="alert"/);
      assert.match(degradedEmptyHtml, /data-testid="business-directory-error"/);
      assert.ok(degradedEmptyHtml.includes(expected.errorLabel));
      assert.match(
        degradedEmptyHtml,
        /<button\b[^>]*type="button"[^>]*data-testid="business-directory-retry"|<button\b[^>]*data-testid="business-directory-retry"[^>]*type="button"/
      );
      assert.ok(degradedEmptyHtml.includes(expected.retryLabel));
      assert.match(degradedEmptyHtml, /min-h-\[44px\][^"]*sm:min-h-9/);
      assert.doesNotMatch(
        degradedEmptyHtml,
        /data-testid="business-directory-empty"/
      );
      assert.doesNotMatch(
        degradedEmptyHtml,
        /data-testid="business-directory-grid"/
      );
      assert.equal(degradedEmptyHtml.includes(expected.zeroSummary), false);
      assert.doesNotMatch(degradedEmptyHtml, /role="status"/);

      // Partial degraded payload still renders loaded businesses cleanly.
      const degradedPartialHtml = renderToStaticMarkup(
        React.createElement(BusinessDirectorySsrFacade, {
          locale,
          initialBusinesses: [SAMPLE_BUSINESS],
          initialTotal: 1,
          initialDegraded: true,
        })
      );
      assert.match(
        degradedPartialHtml,
        /data-testid="business-directory-grid"/
      );
      assert.match(
        degradedPartialHtml,
        /data-testid="business-card-cellphones-com-vn"/
      );
      assert.ok(degradedPartialHtml.includes(expected.oneSummary));
      assert.doesNotMatch(
        degradedPartialHtml,
        /data-testid="business-directory-error"/
      );
      assert.doesNotMatch(
        degradedPartialHtml,
        /data-testid="business-directory-empty"/
      );

      // Healthy empty directory preserves empty state and 0-of-0 count.
      const healthyEmptyHtml = renderToStaticMarkup(
        React.createElement(BusinessDirectorySsrFacade, {
          locale,
          initialBusinesses: [],
          initialTotal: 0,
          initialDegraded: false,
        })
      );
      assert.ok(healthyEmptyHtml.includes(expected.zeroSummary));
      assert.match(healthyEmptyHtml, /data-testid="business-directory-empty"/);
      assert.doesNotMatch(
        healthyEmptyHtml,
        /data-testid="business-directory-error"/
      );
      assert.doesNotMatch(
        healthyEmptyHtml,
        /data-testid="business-directory-retry"/
      );
    }

    // Pure Server Component invariants remain intact.
    assert.doesNotMatch(facadeSrc, /['"]use client['"]/);
    assert.doesNotMatch(
      facadeSrc,
      /\bIntentLink\b|@\/lib\/navigation|next\/link|next-intl|BusinessLogoImage/
    );
  });

  it('propagates initialDegraded into BusinessDirectoryView SSR, suppresses 0-of-0/empty outage UI, and wires Retry + prop resync', () => {
    for (const locale of ['vi', 'en'] as const) {
      const expected = EXPECTED_COPY[locale];

      const degradedEmptyHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: {} },
          React.createElement(BusinessDirectoryView, {
            locale,
            initialBusinesses: [],
            initialTotal: 0,
            initialDegraded: true,
          })
        )
      );

      assert.ok(
        !degradedEmptyHtml.includes('\uFFFD'),
        `${locale}: zero mojibake`
      );
      assert.match(degradedEmptyHtml, /role="alert"/);
      assert.match(degradedEmptyHtml, /data-testid="business-directory-error"/);
      assert.ok(degradedEmptyHtml.includes(expected.errorLabel));
      assert.match(
        degradedEmptyHtml,
        /<button\b[^>]*type="button"[^>]*data-testid="business-directory-retry"|<button\b[^>]*data-testid="business-directory-retry"[^>]*type="button"/
      );
      assert.ok(degradedEmptyHtml.includes(expected.retryLabel));
      assert.match(degradedEmptyHtml, /min-h-\[44px\][^"]*sm:min-h-9/);
      assert.doesNotMatch(
        degradedEmptyHtml,
        /data-testid="business-directory-empty"/
      );
      assert.doesNotMatch(
        degradedEmptyHtml,
        /data-testid="business-directory-grid"/
      );
      assert.equal(degradedEmptyHtml.includes(expected.zeroSummary), false);

      // Partial degraded payload renders the loaded businesses cleanly.
      const degradedPartialHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: {} },
          React.createElement(BusinessDirectoryView, {
            locale,
            initialBusinesses: [SAMPLE_BUSINESS],
            initialTotal: 1,
            initialDegraded: true,
          })
        )
      );
      assert.match(
        degradedPartialHtml,
        /data-testid="business-directory-grid"/
      );
      assert.match(
        degradedPartialHtml,
        /data-testid="business-card-cellphones-com-vn"/
      );
      assert.ok(degradedPartialHtml.includes(expected.oneSummary));
      assert.doesNotMatch(
        degradedPartialHtml,
        /data-testid="business-directory-error"/
      );
      assert.doesNotMatch(
        degradedPartialHtml,
        /data-testid="business-directory-empty"/
      );

      // Healthy empty state keeps showing empty card and 0-of-0 summary.
      const healthyEmptyHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: {} },
          React.createElement(BusinessDirectoryView, {
            locale,
            initialBusinesses: [],
            initialTotal: 0,
            initialDegraded: false,
          })
        )
      );
      assert.ok(healthyEmptyHtml.includes(expected.zeroSummary));
      assert.match(healthyEmptyHtml, /data-testid="business-directory-empty"/);
      assert.doesNotMatch(
        healthyEmptyHtml,
        /data-testid="business-directory-error"/
      );
    }

    // Verify prop resync ref/effect and Retry handler wiring in BusinessDirectoryView.tsx.
    assert.match(viewSrc, /prev\.degraded\s*===\s*normalizedInitialDegraded/);
    assert.match(viewSrc, /degraded:\s*normalizedInitialDegraded/);
    assert.match(
      viewSrc,
      /const handleRetry = \(\) => \{\s*const current = committedStateRef\.current;\s*void fetchBusinesses\(current\.q, current\.role\);\s*\};/
    );
    assert.match(
      viewSrc,
      /disabled=\{loading\}[\s\S]*?onClick=\{handleRetry\}[\s\S]*?data-testid="business-directory-retry"/
    );
  });

  it('recognizes business-directory-retry in LazyBusinessDirectoryView detection, observation, and replay while keeping healthy visits zero-JS', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    // 1. SSR renders degraded facade cleanly inside LazyBusinessDirectoryView.
    const lazyDegradedSsr = renderToStaticMarkup(
      React.createElement(LazyBusinessDirectoryView, {
        locale: 'vi',
        initialBusinesses: [],
        initialTotal: 0,
        initialDegraded: true,
        ssrFallback: React.createElement(BusinessDirectorySsrFacade, {
          locale: 'vi',
          initialBusinesses: [],
          initialTotal: 0,
          initialDegraded: true,
        }),
      })
    );
    assert.match(lazyDegradedSsr, /data-testid="business-directory-error"/);
    assert.match(lazyDegradedSsr, /data-testid="business-directory-retry"/);
    assert.doesNotMatch(
      lazyDegradedSsr,
      /data-testid="business-directory-empty"/
    );
    assert.equal(hasDirectoryQuerySearch(''), false);

    // 2. detectDirectoryControlTestId matches retry directly and via nested children,
    //    while rejecting non-control containers and selector injection strings.
    const directRetryEl = {
      getAttribute: (name: string) =>
        name === 'data-testid' ? 'business-directory-retry' : null,
      closest: () => null,
    } as unknown as EventTarget;
    assert.equal(
      detectDirectoryControlTestId(directRetryEl),
      'business-directory-retry'
    );

    const nestedRetryChildEl = {
      getAttribute: () => null,
      closest: (selector: string) =>
        selector.includes('[data-testid="business-directory-retry"]')
          ? {
              getAttribute: (name: string) =>
                name === 'data-testid' ? 'business-directory-retry' : null,
            }
          : null,
    } as unknown as EventTarget;
    assert.equal(
      detectDirectoryControlTestId(nestedRetryChildEl),
      'business-directory-retry'
    );

    const alertContainerEl = {
      getAttribute: (name: string) =>
        name === 'data-testid' ? 'business-directory-error' : null,
      closest: () => null,
    } as unknown as EventTarget;
    assert.equal(detectDirectoryControlTestId(alertContainerEl), null);

    const injectedRetryEl = {
      getAttribute: (name: string) =>
        name === 'data-testid' ? 'business-directory-retry"][onclick="x' : null,
      closest: () => null,
    } as unknown as EventTarget;
    assert.equal(detectDirectoryControlTestId(injectedRetryEl), null);

    // 3. observeDirectoryFacadeInteraction captures retry clicks and ignores plain alert text clicks.
    const originalWindow = globalThis.window;
    const { mockWindow } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    const containerListeners = new Map<string, Set<EventListener>>();
    const fakeContainer = {
      addEventListener(type: string, listener: EventListener) {
        let bucket = containerListeners.get(type);
        if (!bucket) {
          bucket = new Set();
          containerListeners.set(type, bucket);
        }
        bucket.add(listener);
      },
      removeEventListener(type: string, listener: EventListener) {
        containerListeners.get(type)?.delete(listener);
      },
      querySelector: () => null,
    } as unknown as HTMLElement;

    const dispatch = (type: string, event: unknown) => {
      for (const fn of [...(containerListeners.get(type) ?? [])]) {
        fn(event as Event);
      }
    };

    try {
      const pending = createEmptyPendingDirectoryInteraction();
      let preloads = 0;
      let mounts = 0;
      const pointerStates: boolean[] = [];

      const cleanup = observeDirectoryFacadeInteraction(fakeContainer, {
        pending,
        onPreload: () => {
          preloads += 1;
        },
        onMount: () => {
          mounts += 1;
        },
        onPointerDownChange: (active) => {
          pointerStates.push(active);
        },
      });

      // Clicking alert text outside the Retry button does not hydrate.
      dispatch('pointerdown', { target: alertContainerEl });
      dispatch('click', { target: alertContainerEl });
      assert.equal(preloads, 0);
      assert.equal(mounts, 0);
      assert.equal(pending.retryDirectory, false);

      // Clicking nested span inside Retry button preloads, holds pointer press,
      // captures retryDirectory + focusTestId, and triggers mount.
      dispatch('pointerdown', { target: nestedRetryChildEl });
      assert.equal(preloads, 1);
      assert.deepEqual(pointerStates, [true]);

      dispatch('focusin', { target: nestedRetryChildEl });
      assert.equal(pending.focusTestId, 'business-directory-retry');

      dispatch('click', { target: nestedRetryChildEl });
      assert.equal(pending.retryDirectory, true);
      assert.equal(pending.submitSearch, false);
      assert.equal(pending.clearSearch, false);
      assert.equal(pending.roleTestId, null);
      assert.deepEqual(pointerStates, [true, false]);
      assert.ok(mounts >= 1);

      // Clicking a role pill afterward supersedes pending retryDirectory.
      const roleEl = {
        getAttribute: (name: string) =>
          name === 'data-testid' ? 'business-role-filter-all' : null,
        closest: () => null,
      } as unknown as EventTarget;
      dispatch('click', { target: roleEl });
      assert.equal(pending.roleTestId, 'business-role-filter-all');
      assert.equal(pending.retryDirectory, false);

      // Clicking Retry while a role pill or search submit is already pending
      // preserves the queued action instead of discarding it.
      dispatch('click', { target: nestedRetryChildEl });
      assert.equal(pending.roleTestId, 'business-role-filter-all');
      assert.equal(pending.retryDirectory, false);

      pending.roleTestId = null;
      pending.submitSearch = true;
      dispatch('click', { target: nestedRetryChildEl });
      assert.equal(pending.submitSearch, true);
      assert.equal(pending.retryDirectory, false);

      cleanup();
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }

    // 3b. fallbackRetryDirectory reloads the page when chunk load fails after Retry.
    let reloads = 0;
    const originalWindowForFallback = globalThis.window;
    (globalThis as unknown as { window: unknown }).window = {
      location: {
        reload() {
          reloads += 1;
        },
      },
    };
    try {
      const fallbackPending = createEmptyPendingDirectoryInteraction();
      assert.equal(fallbackRetryDirectory(fallbackPending), false);
      assert.equal(reloads, 0);

      fallbackPending.retryDirectory = true;
      assert.equal(fallbackRetryDirectory(fallbackPending), true);
      assert.equal(reloads, 1);
      assert.equal(fallbackPending.retryDirectory, false);
    } finally {
      (
        globalThis as unknown as { window: typeof originalWindowForFallback }
      ).window = originalWindowForFallback;
    }

    // 4. replayPendingDirectoryInteraction clicks [data-testid="business-directory-retry"]
    //    and restores focus when lost during facade -> interactive swap.
    const events: string[] = [];
    let inputValue = '';
    const searchInput = {
      get value() {
        return inputValue;
      },
      set value(v: string) {
        inputValue = v;
        events.push(`set:${v}`);
      },
      dispatchEvent(ev: Event) {
        events.push(`dispatch:${ev.type}`);
        return true;
      },
    };
    const retryBtn = {
      click() {
        events.push('click:retry');
      },
      focus() {
        events.push('focus:retry');
      },
    };
    const roleBtn = {
      click() {
        events.push('click:role');
      },
    };

    const replayContainer = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector === '[data-testid="business-directory-retry"]') {
          return retryBtn;
        }
        if (selector === '[data-testid="business-directory-search-input"]') {
          return searchInput;
        }
        if (
          selector === '[data-testid="business-role-filter-manufacturer_brand"]'
        ) {
          return roleBtn;
        }
        return null;
      },
    } as unknown as HTMLElement;

    const originalDoc = globalThis.document;
    const mockBody = {};
    (globalThis as unknown as { document: unknown }).document = {
      body: mockBody,
      documentElement: {},
      activeElement: mockBody,
    };

    try {
      // Direct Retry replay fires synchronously and restores focus.
      const pending = createEmptyPendingDirectoryInteraction();
      pending.retryDirectory = true;
      pending.focusTestId = 'business-directory-retry';
      const cancelDirect = replayPendingDirectoryInteraction(
        replayContainer,
        pending
      );
      assert.equal(pending.retryDirectory, false);
      assert.deepEqual(events, ['click:retry', 'focus:retry']);
      cancelDirect();

      // Typed query + Retry defers click by one macrotask after updating input value.
      events.length = 0;
      inputValue = '';
      pending.query = 'vinfast';
      pending.retryDirectory = true;
      const cancelDeferred = replayPendingDirectoryInteraction(
        replayContainer,
        pending
      );
      assert.equal(inputValue, 'vinfast');
      assert.equal(events.includes('click:retry'), false);
      t.mock.timers.runAll();
      assert.ok(events.includes('click:retry'));
      cancelDeferred();

      // Role click takes precedence over retryDirectory so no duplicate fetch fires.
      events.length = 0;
      pending.roleTestId = 'business-role-filter-manufacturer_brand';
      pending.retryDirectory = true;
      const cancelCombined = replayPendingDirectoryInteraction(
        replayContainer,
        pending
      );
      t.mock.timers.runAll();
      assert.deepEqual(events, ['click:role']);
      cancelCombined();

      // Disconnected container drains pending.retryDirectory without firing click.
      events.length = 0;
      pending.retryDirectory = true;
      replayPendingDirectoryInteraction(
        { ...replayContainer, isConnected: false } as unknown as HTMLElement,
        pending
      );
      assert.equal(pending.retryDirectory, false);
      assert.deepEqual(events, []);
    } finally {
      (globalThis as unknown as { document: typeof originalDoc }).document =
        originalDoc;
    }

    // Keep LazyBusinessDirectoryView React-only at runtime.
    const runtimeImports = [
      ...lazySrc.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"];/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(runtimeImports, ['react']);
  });

  it('keeps all modified files free of em/en-dashes, mojibake, console calls, and hardcoded hex colors', () => {
    for (const [label, src] of [
      ['businesses/page.tsx', pageSrc],
      ['BusinessDirectorySsrFacade.tsx', facadeSrc],
      ['LazyBusinessDirectoryView.tsx', lazySrc],
      ['BusinessDirectoryView.tsx', viewSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em/en-dashes`
      );
      assert.equal(
        src.includes('\uFFFD'),
        false,
        `${label} must contain zero mojibake`
      );
      assert.doesNotMatch(
        src,
        /\bconsole\.(?:log|debug|info|warn|error)\b/,
        `${label} must not log to console`
      );
      const codeOnly = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.doesNotMatch(
        codeOnly,
        /#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\b/i,
        `${label} must contain zero hardcoded hex colors`
      );
    }
  });
});
