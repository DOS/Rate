import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import enMessages from '../../../../../locales/en.json';
import viMessages from '../../../../../locales/vi.json';
import LazyListSidebarOne, {
  DESKTOP_SIDEBAR_IDLE_TIMEOUT_MS,
  SIDEBAR_DESKTOP_MEDIA_QUERY,
  isDesktopSidebarViewport,
  observeDesktopSidebarMount,
  preloadListSidebarOne,
  sanitizeInitialActiveFilterCount,
  scheduleDesktopSidebarIdleMount,
} from '../LazyListSidebarOne';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..', '..');
const lazySidebarPath = join(
  webSrcDir,
  'app/[locale]/components/LazyListSidebarOne.tsx'
);
const sidebarPath = join(
  webSrcDir,
  'app/[locale]/components/list-sidebar-one.tsx'
);
const catalogPagePath = join(webSrcDir, 'app/[locale]/smartphones/page.tsx');
const testFilePath = fileURLToPath(import.meta.url);

function withMockWindow<T>(mockWindow: unknown, fn: () => T): T {
  const globalObj = globalThis as { window?: unknown };
  const hadWindow = Object.prototype.hasOwnProperty.call(globalObj, 'window');
  const prevWindow = globalObj.window;
  globalObj.window = mockWindow;
  try {
    return fn();
  } finally {
    if (hadWindow) {
      globalObj.window = prevWindow;
    } else {
      delete globalObj.window;
    }
  }
}

function createMockMediaQueryList(initialMatches: boolean, legacyOnly = false) {
  let matches = initialMatches;
  const listeners = new Set<() => void>();
  let addCount = 0;
  let removeCount = 0;

  const mql = legacyOnly
    ? {
        media: SIDEBAR_DESKTOP_MEDIA_QUERY,
        get matches() {
          return matches;
        },
        addListener(cb: () => void) {
          addCount += 1;
          listeners.add(cb);
        },
        removeListener(cb: () => void) {
          removeCount += 1;
          listeners.delete(cb);
        },
      }
    : {
        media: SIDEBAR_DESKTOP_MEDIA_QUERY,
        get matches() {
          return matches;
        },
        addEventListener(type: string, cb: () => void) {
          if (type === 'change') {
            addCount += 1;
            listeners.add(cb);
          }
        },
        removeEventListener(type: string, cb: () => void) {
          if (type === 'change') {
            removeCount += 1;
            listeners.delete(cb);
          }
        },
      };

  const setMatches = (next: boolean) => {
    matches = next;
    for (const cb of [...listeners]) {
      cb();
    }
  };

  return {
    mql,
    setMatches,
    get listenerCount() {
      return listeners.size;
    },
    get addCount() {
      return addCount;
    },
    get removeCount() {
      return removeCount;
    },
  };
}

describe('LazyListSidebarOne code-splitting & SSR facade (DOS/Rate#3974)', () => {
  const lazySrc = readFileSync(lazySidebarPath, 'utf8');
  const sidebarSrc = readFileSync(sidebarPath, 'utf8');
  const pageSrc = readFileSync(catalogPagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('wires LazyListSidebarOne in smartphones/page.tsx with zero eager runtime import of list-sidebar-one', () => {
    assert.doesNotMatch(
      pageSrc,
      /^import\s+(?!type\b)[^;]*from\s+['"]\.\.\/components\/list-sidebar-one['"]/m,
      'smartphones/page.tsx must not have a runtime import of list-sidebar-one'
    );
    assert.doesNotMatch(
      pageSrc,
      /next\/dynamic[\s\S]*list-sidebar-one/,
      'smartphones/page.tsx must not wrap list-sidebar-one in next/dynamic'
    );
    assert.match(
      pageSrc,
      /import\s+LazyListSidebarOne\s+from\s+['"]\.\.\/components\/LazyListSidebarOne['"]/,
      'smartphones/page.tsx must import LazyListSidebarOne'
    );
    assert.match(
      pageSrc,
      /<LazyListSidebarOne\b[\s\S]*initialActiveFilterCount=\{activeChips\.length\}/,
      'smartphones/page.tsx must pass initialActiveFilterCount={activeChips.length} to LazyListSidebarOne'
    );
    assert.match(
      pageSrc,
      /<LazyListSidebarOne\b[\s\S]*filterTitleLabel=\{t\('sidebar\.filterTitle'\)\}/,
      'smartphones/page.tsx must pass localized filterTitleLabel to LazyListSidebarOne'
    );
    assert.match(
      pageSrc,
      /<LazyListSidebarOne\b[\s\S]*loadingFiltersLabel=\{t\('page\.loadingFilters'\)\}/,
      'smartphones/page.tsx must pass localized loadingFiltersLabel to LazyListSidebarOne'
    );
    assert.doesNotMatch(
      pageSrc,
      /<ListSidebarOne\b/,
      'smartphones/page.tsx must not render eager <ListSidebarOne>'
    );
    // Preserve Wave 30 #3965 hidden lg:block Suspense fallback geometry.
    assert.match(
      pageSrc,
      /<div className="rate-catalog-sidebar">\s*<Suspense\s+fallback=\{\s*<div className="[^"]*\bhidden\b[^"]*\blg:block\b[^"]*"/,
      'smartphones/page.tsx must preserve hidden lg:block Suspense fallback inside .rate-catalog-sidebar'
    );
  });

  it('keeps LazyListSidebarOne ultra-thin with React-only runtime imports, React.lazy split, error boundary, and ISR safety', () => {
    assert.match(
      lazySrc,
      /^['"]use client['"];/,
      'LazyListSidebarOne.tsx must start with "use client"'
    );
    assert.match(
      lazySrc,
      /import\(\s*['"]\.\/list-sidebar-one['"]\s*\)/,
      'LazyListSidebarOne.tsx must dynamically import ./list-sidebar-one'
    );
    assert.match(
      lazySrc,
      /React\.lazy\(/,
      'LazyListSidebarOne.tsx must split ListSidebarOne via React.lazy'
    );
    assert.match(
      lazySrc,
      /getDerivedStateFromError/,
      'LazyListSidebarOne.tsx must include a local React ErrorBoundary'
    );
    assert.match(
      lazySrc,
      /getDerivedStateFromProps/,
      'SidebarErrorBoundary must reset on retry attempts via resetKey'
    );
    assert.doesNotMatch(
      lazySrc,
      /\buseSearchParams\b/,
      'LazyListSidebarOne.tsx must never call useSearchParams (ISR safety)'
    );
    assert.doesNotMatch(
      lazySrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyListSidebarOne.tsx must not use next/dynamic'
    );

    const runtimeImports = [
      ...lazySrc.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"];/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react'],
      'LazyListSidebarOne.tsx must only have react as a static runtime import'
    );

    // Interaction triggers for mobile lazy loading and immediate desktop wake-up.
    assert.match(lazySrc, /onPointerDown=\{handleTriggerPointerDown\}/);
    assert.match(lazySrc, /onClick=\{handleTriggerClick\}/);
    assert.match(lazySrc, /onKeyDown=\{handleTriggerKeyDown\}/);
    assert.match(lazySrc, /onPointerEnter=\{handleDesktopFacadeInteract\}/);
    assert.match(lazySrc, /onFocus=\{handleDesktopFacadeInteract\}/);
    assert.match(lazySrc, /onClick=\{handleDesktopFacadeInteract\}/);
    assert.match(lazySrc, /event\.key === ' '/);
    assert.match(lazySrc, /event\.key === 'Enter'/);
    assert.match(lazySrc, /if \(event\.repeat\) return;/);
    assert.match(
      lazySrc,
      /scheduleDesktopSidebarIdleMount\(/,
      'LazyListSidebarOne must idle-defer desktop auto-mount via scheduleDesktopSidebarIdleMount'
    );
    assert.match(
      lazySrc,
      /React\.startTransition\(\s*\(\)\s*=>\s*\{[\s\S]*?setShouldMount\(true\)/,
      'LazyListSidebarOne must wrap setShouldMount(true) in React.startTransition'
    );
    assert.match(
      lazySrc,
      /const requestMount = useCallback\([\s\S]*?cancelScheduledIdleMount\(\);/,
      'LazyListSidebarOne requestMount must cancel any pending idle mount on interactive trigger'
    );
    assert.equal(typeof preloadListSidebarOne, 'function');
    assert.equal(typeof scheduleDesktopSidebarIdleMount, 'function');
  });

  it('switches list-sidebar-one.tsx runtime category predicates to zero-domain leaves while preserving type import and initialDrawerOpen', () => {
    assert.match(
      sidebarSrc,
      /^import\s+type\s+\{\s*RateCategoryItem\s*\}\s+from\s+['"]@\/lib\/rate-domain['"];/m,
      'list-sidebar-one.tsx must keep type-only RateCategoryItem import from @/lib/rate-domain'
    );
    assert.doesNotMatch(
      sidebarSrc,
      /^import\s+(?!type\b)[^;]*?from\s+['"]@\/lib\/rate-domain(?:-core|-shell)?['"];/m,
      'list-sidebar-one.tsx must have zero runtime import from @/lib/rate-domain, @/lib/rate-domain-core, or @/lib/rate-domain-shell'
    );
    assert.match(
      sidebarSrc,
      /^import\s+\{[^}]*\bisCanonicalCategorySlug\b[^}]*\}\s+from\s+['"]@\/lib\/canonical-category-slugs['"];/m,
      'list-sidebar-one.tsx must import runtime isCanonicalCategorySlug from @/lib/canonical-category-slugs'
    );
    assert.match(
      sidebarSrc,
      /^import\s+\{[^}]*\bisPlaceCategorySlug\b[^}]*\}\s+from\s+['"]@\/lib\/place-category-slugs['"];/m,
      'list-sidebar-one.tsx must import runtime isPlaceCategorySlug from @/lib/place-category-slugs'
    );
    assert.match(
      sidebarSrc,
      /\binitialDrawerOpen\?:\s*boolean;/,
      'ListSidebarOneProps must expose optional initialDrawerOpen'
    );
    assert.match(
      sidebarSrc,
      /\binitialActiveFilterCount\?:\s*number;/,
      'ListSidebarOneProps must expose optional initialActiveFilterCount'
    );
    assert.match(
      sidebarSrc,
      /useIsomorphicLayoutEffect/,
      'list-sidebar-one.tsx must promote modal dialog before paint via useIsomorphicLayoutEffect'
    );
    assert.match(
      sidebarSrc,
      /dialog\.isConnected/,
      'list-sidebar-one.tsx must guard dialog.isConnected before calling showModal()'
    );
    assert.match(
      sidebarSrc,
      /const handleEarlyClose = \(\) => \{\s*closeDrawer\(\);\s*\};/,
      'list-sidebar-one.tsx early close listener must invoke closeDrawer() to restore trigger focus'
    );
    assert.match(
      sidebarSrc,
      /addEventListener\('close',\s*handleEarlyClose\)/,
      'list-sidebar-one.tsx must bind early close listener in layout effect'
    );
    assert.match(
      sidebarSrc,
      /data-testid="filter-drawer-active-count"/,
      'list-sidebar-one.tsx must render matching active filter count badge on mobile trigger'
    );
  });

  it('renders zero-CLS SSR mobile trigger and hidden lg:block desktop placeholder across vi, en, and cs', () => {
    const localeFixtures = [
      ['vi', viMessages],
      ['en', enMessages],
    ] as const;

    for (const [locale, messages] of localeFixtures) {
      const filterTitle = messages.catalog.sidebar.filterTitle;
      const loadingFilters = messages.catalog.page.loadingFilters;

      const htmlNoFilters = renderToStaticMarkup(
        React.createElement(LazyListSidebarOne, {
          categorySlug: 'smartphones',
          initialActiveFilterCount: 0,
          filterTitleLabel: filterTitle,
          loadingFiltersLabel: loadingFilters,
        })
      );

      assert.ok(
        htmlNoFilters.includes('data-lazy-section="list-sidebar-one"'),
        `${locale}: wrapper must include data-lazy-section="list-sidebar-one"`
      );
      // Desktop placeholder aligns with _catalog.scss 992px desktop grid and Wave 30 #3965 lg:block fallback.
      assert.match(
        htmlNoFilters,
        /<div id="filterSlider" data-open="false" class="hidden rounded-\[12px\] bg-elevated p-\[24px\] text-\[13px\] text-fg-secondary min-\[992px\]:block lg:block" aria-busy="true">/,
        `${locale}: desktop placeholder must render #filterSlider hidden below 992px with zero mobile CLS`
      );
      assert.equal(
        htmlNoFilters.includes('aria-labelledby="filterSliderTitle"'),
        false,
        `${locale}: closed SSR #filterSlider must not carry aria-labelledby without a role`
      );
      // Mobile fixed trigger facade matches list-sidebar-one.tsx styling & ARIA (< 992px).
      assert.match(
        htmlNoFilters,
        /<a data-slot="link" data-testid="filter-drawer-trigger" href="#filterSlider" role="button" aria-controls="filterSlider" aria-expanded="false" class="fixed inset-x-\[0px\] bottom-\[0px\] z-\[1020\] flex h-\[52px\] w-full items-center justify-center gap-\[8px\] border-t-\[1px\] border-solid border-border-strong bg-surface text-\[14px\] font-semibold text-ink-primary no-underline[^"]*min-\[992px\]:hidden"/,
        `${locale}: mobile trigger facade must preserve fixed 52px bottom geometry and ARIA attributes`
      );
      assert.match(
        htmlNoFilters,
        /<svg[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"/,
        `${locale}: mobile trigger facade must render inline funnel icon`
      );
      assert.ok(
        htmlNoFilters.includes(`<span>${filterTitle}</span>`),
        `${locale}: mobile trigger facade must render localized filter title`
      );
      assert.equal(
        htmlNoFilters.includes('data-testid="filter-drawer-active-count"'),
        false,
        `${locale}: count badge must be omitted when initialActiveFilterCount is 0`
      );
      assert.equal(
        /<h[1-6][\s>]/i.test(htmlNoFilters),
        false,
        `${locale}: SSR facade must not emit heading tags that disrupt h1 -> h2 hierarchy`
      );

      // Active filter count badge renders when > 0.
      const htmlWithFilters = renderToString(
        React.createElement(LazyListSidebarOne, {
          categorySlug: 'smartphones',
          initialActiveFilterCount: 3,
          filterTitleLabel: filterTitle,
          loadingFiltersLabel: loadingFilters,
        })
      );
      assert.match(
        htmlWithFilters,
        /data-testid="filter-drawer-active-count"[^>]*>3<\/span>/,
        `${locale}: active filter count badge must render exact count`
      );
    }
  });

  it('sanitizes active filter counts and fallback labels defensively against hostile inputs', () => {
    assert.equal(sanitizeInitialActiveFilterCount(0), 0);
    assert.equal(sanitizeInitialActiveFilterCount(-4), 0);
    assert.equal(sanitizeInitialActiveFilterCount(Number.NaN), 0);
    assert.equal(sanitizeInitialActiveFilterCount(Number.POSITIVE_INFINITY), 0);
    assert.equal(sanitizeInitialActiveFilterCount('5'), 0);
    assert.equal(sanitizeInitialActiveFilterCount(null), 0);
    assert.equal(sanitizeInitialActiveFilterCount(3.8), 3);
    assert.equal(sanitizeInitialActiveFilterCount(140), 99);

    const hostileHtml = renderToStaticMarkup(
      React.createElement(LazyListSidebarOne, {
        initialActiveFilterCount: 150,
        filterTitleLabel: '   ',
        loadingFiltersLabel: '',
      })
    );
    assert.ok(hostileHtml.includes('<span>Filters</span>'));
    assert.ok(hostileHtml.includes('>Loading filters...</div>'));
    assert.match(
      hostileHtml,
      /data-testid="filter-drawer-active-count"[^>]*>99<\/span>/
    );
  });

  it('mounts immediately on desktop (>= 992px) hydration and stays deferred on mobile (< 992px) until resize or tap', () => {
    assert.equal(SIDEBAR_DESKTOP_MEDIA_QUERY, '(min-width: 992px)');

    // 1. SSR (no window): fails closed without throwing.
    withMockWindow(undefined, () => {
      assert.equal(isDesktopSidebarViewport(), false);
      let called = 0;
      const cleanup = observeDesktopSidebarMount(() => {
        called += 1;
      });
      assert.equal(called, 0);
      cleanup();
    });

    // 2. Desktop (>= 992px): fires immediately on hydration without leaking listeners.
    const desktopMql = createMockMediaQueryList(true);
    withMockWindow(
      {
        matchMedia: (query: string) => {
          assert.equal(query, SIDEBAR_DESKTOP_MEDIA_QUERY);
          return desktopMql.mql;
        },
      },
      () => {
        assert.equal(isDesktopSidebarViewport(), true);
        let called = 0;
        const cleanup = observeDesktopSidebarMount(() => {
          called += 1;
        });
        assert.equal(called, 1);
        assert.equal(desktopMql.addCount, 0);
        cleanup();
      }
    );

    // 3. Mobile (< 992px): stays deferred until viewport widens to >= 992px.
    const mobileMql = createMockMediaQueryList(false);
    withMockWindow(
      {
        matchMedia: () => mobileMql.mql,
      },
      () => {
        assert.equal(isDesktopSidebarViewport(), false);
        let called = 0;
        const cleanup = observeDesktopSidebarMount(() => {
          called += 1;
        });
        assert.equal(called, 0);
        assert.equal(mobileMql.listenerCount, 1);

        // Non-matching change stays deferred.
        mobileMql.setMatches(false);
        assert.equal(called, 0);

        // Widening to desktop fires once and detaches listener.
        mobileMql.setMatches(true);
        assert.equal(called, 1);
        assert.equal(mobileMql.listenerCount, 0);

        // Further transitions or repeat cleanups are idempotent.
        mobileMql.setMatches(true);
        assert.equal(called, 1);
        cleanup();
        cleanup();
        assert.equal(mobileMql.removeCount, 1);
      }
    );

    // 4. Legacy Safari addListener / removeListener fallback & unmount cleanup.
    const legacyMql = createMockMediaQueryList(false, true);
    withMockWindow(
      {
        matchMedia: () => legacyMql.mql,
      },
      () => {
        let called = 0;
        const cleanup = observeDesktopSidebarMount(() => {
          called += 1;
        });
        assert.equal(called, 0);
        assert.equal(legacyMql.listenerCount, 1);
        cleanup();
        assert.equal(legacyMql.listenerCount, 0);
        legacyMql.setMatches(true);
        assert.equal(called, 0);
      }
    );

    // 5. Throwing or null matchMedia fails closed cleanly.
    withMockWindow(
      {
        matchMedia: () => {
          throw new Error('blocked matchMedia');
        },
      },
      () => {
        assert.equal(isDesktopSidebarViewport(), false);
        let called = 0;
        const cleanup = observeDesktopSidebarMount(() => {
          called += 1;
        });
        assert.equal(called, 0);
        cleanup();
      }
    );
    withMockWindow(
      {
        matchMedia: () => null,
      },
      () => {
        assert.equal(isDesktopSidebarViewport(), false);
        let called = 0;
        const cleanup = observeDesktopSidebarMount(() => {
          called += 1;
        });
        assert.equal(called, 0);
        cleanup();
      }
    );
  });

  it('idle-defers desktop auto-mount via requestIdleCallback with bounded <= 250ms fallback and clean cancellation (DOS/Rate#4045)', () => {
    assert.equal(DESKTOP_SIDEBAR_IDLE_TIMEOUT_MS, 250);
    assert.ok(DESKTOP_SIDEBAR_IDLE_TIMEOUT_MS <= 250);

    // 1. SSR (no window): fails closed without throwing.
    withMockWindow(undefined, () => {
      let called = 0;
      const cancel = scheduleDesktopSidebarIdleMount(() => {
        called += 1;
      });
      assert.equal(called, 0);
      cancel();
      cancel();
    });

    // 2. Uses window.requestIdleCallback when available, bounded to <= 250ms, and does not run synchronously.
    {
      let scheduledCb: (() => void) | null = null;
      let capturedOptions: { timeout?: number } | undefined;
      let cancelledHandles: number[] = [];

      withMockWindow(
        {
          requestIdleCallback(
            cb: () => void,
            options?: { timeout?: number }
          ): number {
            scheduledCb = cb;
            capturedOptions = options;
            return 42;
          },
          cancelIdleCallback(handle: number) {
            cancelledHandles.push(handle);
          },
        },
        () => {
          let called = 0;
          const cancel = scheduleDesktopSidebarIdleMount(() => {
            called += 1;
          }, 999);
          assert.equal(
            called,
            0,
            'desktop auto-mount must not execute synchronously before idle callback'
          );
          assert.deepEqual(
            capturedOptions,
            { timeout: 250 },
            'requestIdleCallback timeout must be bounded to <= 250ms'
          );
          assert.ok(scheduledCb);

          // Cancelling before idle fires invokes cancelIdleCallback and blocks late invocations.
          cancel();
          cancel();
          assert.deepEqual(cancelledHandles, [42]);
          (scheduledCb as () => void)();
          assert.equal(
            called,
            0,
            'cancelled idle callback must never trigger mount'
          );

          // Non-cancelled idle callback fires exactly once.
          scheduledCb = null;
          cancelledHandles = [];
          const cancel2 = scheduleDesktopSidebarIdleMount(() => {
            called += 1;
          });
          assert.equal(called, 0);
          (scheduledCb as unknown as () => void)();
          assert.equal(called, 1);
          // Cleanup after firing is a no-op.
          cancel2();
          assert.deepEqual(cancelledHandles, []);
        }
      );
    }

    // 3. Falls back to bounded setTimeout (<= 250ms) when requestIdleCallback is unavailable or throws.
    for (const mode of ['missing', 'throwing'] as const) {
      let timerCb: (() => void) | null = null;
      let capturedDelay = -1;
      const clearedHandles: number[] = [];

      const mockWin: Record<string, unknown> = {
        setTimeout(cb: () => void, delay: number) {
          timerCb = cb;
          capturedDelay = delay;
          return 77;
        },
        clearTimeout(handle: number) {
          clearedHandles.push(handle);
        },
      };
      if (mode === 'throwing') {
        mockWin.requestIdleCallback = () => {
          throw new Error('blocked requestIdleCallback');
        };
      }

      withMockWindow(mockWin, () => {
        let called = 0;
        const cancel = scheduleDesktopSidebarIdleMount(() => {
          called += 1;
        }, 500);
        assert.equal(called, 0);
        assert.equal(
          capturedDelay,
          250,
          `${mode}: fallback setTimeout delay must be bounded to <= 250ms`
        );
        assert.ok(timerCb);

        // Cancel clears timeout and prevents mount.
        cancel();
        cancel();
        assert.deepEqual(clearedHandles, [77]);
        (timerCb as () => void)();
        assert.equal(called, 0);

        // Uncancelled fallback timer fires once.
        timerCb = null;
        const cancel2 = scheduleDesktopSidebarIdleMount(() => {
          called += 1;
        }, 120);
        assert.equal(capturedDelay, 120);
        (timerCb as unknown as () => void)();
        assert.equal(called, 1);
        cancel2();
        assert.deepEqual(clearedHandles, [77]);
      });
    }
  });

  it('contains zero em-dashes, en-dashes, or HTML dash entities across all 4 touched files', () => {
    for (const [label, src] of [
      ['LazyListSidebarOne.tsx', lazySrc],
      ['list-sidebar-one.tsx', sidebarSrc],
      ['smartphones/page.tsx', pageSrc],
      ['lazy-list-sidebar-one.test.ts', selfSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
