import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import BusinessDirectorySsrFacade from '../BusinessDirectorySsrFacade';
import LazyBusinessDirectoryView, {
  createEmptyPendingDirectoryInteraction,
  detectDirectoryControlTestId,
  fallbackSubmitDirectoryForm,
  hasDirectoryQuerySearch,
  observeBeforePrintMount,
  observeDirectoryFacadeInteraction,
  observePopStateMount,
  replayPendingDirectoryInteraction,
} from '../LazyBusinessDirectoryView';
import { ROLE_FILTER_GROUPS } from '../business-directory-url';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const require = createRequire(import.meta.url);
const facadePath = join(
  webSrcDir,
  'components/business/BusinessDirectorySsrFacade.tsx'
);
const lazyPath = join(
  webSrcDir,
  'components/business/LazyBusinessDirectoryView.tsx'
);
const pagePath = join(webSrcDir, 'app/[locale]/businesses/page.tsx');

function makeBusiness(
  index: number,
  overrides: Partial<PublicBusinessProfile> = {}
): PublicBusinessProfile {
  const num = index + 1;
  return {
    id: `11111111-1111-4111-8111-${String(399900000000 + num).padStart(12, '0')}`,
    slug: `verified-biz-${num}`,
    name: `Verified Business ${num}`,
    legal_name: `Verified Business ${num} JSC`,
    primary_type: index % 2 === 0 ? 'seller' : 'manufacturer',
    business_roles:
      index % 2 === 0
        ? ['seller', 'distributor', 'service_provider']
        : ['manufacturer', 'brand'],
    country_code: 'VN',
    website_url: `https://biz${num}.example.vn`,
    primary_domain: `biz${num}.example.vn`,
    additional_domains: [],
    logo_url: `https://cdn.rate.vn/businesses/biz-${num}.webp`,
    description: `Verified business ${num} description for SSR facade parity test.`,
    verification_status: 'verified',
    domain_verified_at: '2026-12-01T00:00:00.000Z',
    verified_at: '2026-12-01T00:00:00.000Z',
    approved_listing_count: num + 3,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function extractCardBlock(html: string, slug: string): string {
  const marker = `data-testid="business-card-${slug}"`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `Expected card for ${slug} in SSR HTML`);
  const tagStart = html.lastIndexOf('<div', start);
  assert.notEqual(tagStart, -1, `Expected opening <div for card ${slug}`);
  const nextCard = html.indexOf('data-testid="business-card-', start + 1);
  if (nextCard === -1) {
    return html.slice(tagStart);
  }
  const nextTagStart = html.lastIndexOf('<div', nextCard);
  return html.slice(tagStart, nextTagStart);
}

function extractCardClassTokens(cardBlock: string): string[] {
  const openTagMatch = cardBlock.match(/^<div\b[^>]*>/);
  assert.ok(openTagMatch, `Expected opening card <div> tag in: ${cardBlock}`);
  const classMatch = openTagMatch[0].match(/\bclass="([^"]+)"/);
  assert.ok(
    classMatch,
    `Expected class attribute on card <div>: ${openTagMatch[0]}`
  );
  return classMatch[1]!.split(/\s+/).filter(Boolean);
}

function stripAtRuleBlocks(css: string, atRulePrefix: string): string {
  let result = '';
  let idx = 0;
  while (idx < css.length) {
    const start = css.indexOf(atRulePrefix, idx);
    if (start === -1) {
      result += css.slice(idx);
      break;
    }
    const openBrace = css.indexOf('{', start + atRulePrefix.length);
    if (openBrace === -1) {
      result += css.slice(idx);
      break;
    }
    result += css.slice(idx, start);
    let depth = 0;
    let cursor = openBrace;
    while (cursor < css.length) {
      const ch = css[cursor];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          cursor += 1;
          break;
        }
      }
      cursor += 1;
    }
    idx = cursor;
  }
  return result;
}

function createMockWindow(search = '') {
  const listeners = new Map<string, Set<EventListener>>();
  const mockWindow = {
    location: { search },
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

describe('LazyBusinessDirectoryView & BusinessDirectorySsrFacade (DOS/Rate#3999)', () => {
  const facadeSrc = readFileSync(facadePath, 'utf8');
  const lazySrc = readFileSync(lazyPath, 'utf8');
  const pageSrc = readFileSync(pagePath, 'utf8');

  it('wires LazyBusinessDirectoryView + BusinessDirectorySsrFacade in businesses/page.tsx while preserving route invariants', () => {
    const runtimeViewImports = [
      ...pageSrc.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+['"]@\/components\/business\/BusinessDirectoryView['"];/gm
      ),
    ];
    assert.deepEqual(
      runtimeViewImports,
      [],
      'businesses/page.tsx must not statically import BusinessDirectoryView at runtime'
    );
    assert.doesNotMatch(
      pageSrc,
      /next\/dynamic/,
      'businesses/page.tsx must not use next/dynamic'
    );
    assert.match(
      pageSrc,
      /import\s+BusinessDirectorySsrFacade\s+from\s+['"]@\/components\/business\/BusinessDirectorySsrFacade['"];/
    );
    assert.match(
      pageSrc,
      /import\s+LazyBusinessDirectoryView\s+from\s+['"]@\/components\/business\/LazyBusinessDirectoryView['"];/
    );
    assert.match(pageSrc, /<LazyBusinessDirectoryView\b/);
    assert.match(pageSrc, /ssrFallback=\{\s*<BusinessDirectorySsrFacade\b/);
    assert.doesNotMatch(pageSrc, /<BusinessDirectoryView\b/);

    // Preserves dynamic, metadata, hreflang, noindex guard, and conditional JsonLd
    // while removing the dead revalidate export alongside force-dynamic (DOS/Rate#4506).
    assert.match(pageSrc, /export const dynamic\s*=\s*'force-dynamic';/);
    assert.doesNotMatch(pageSrc, /export const revalidate\b/);
    assert.match(pageSrc, /buildHreflangAlternates\('\/businesses'\)/);
    assert.match(pageSrc, /hasNonIndexableQueryParams\(/);
    assert.match(
      pageSrc,
      /\{businessesStructuredData && <JsonLd data=\{businessesStructuredData\} \/>\}/
    );

    const namedExports = [
      ...pageSrc.matchAll(
        /^export\s+(?:async\s+)?(?:const|function)\s+([A-Za-z0-9_]+)/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      namedExports.sort(),
      ['dynamic', 'generateMetadata'],
      'businesses/page.tsx must only export valid Next.js route symbols'
    );
  });

  it('keeps BusinessDirectorySsrFacade a pure Server Component and LazyBusinessDirectoryView React-only', () => {
    assert.doesNotMatch(
      facadeSrc,
      /['"]use client['"]/,
      'BusinessDirectorySsrFacade.tsx must have zero use client directive'
    );
    assert.doesNotMatch(
      facadeSrc,
      /\bIntentLink\b|@\/lib\/navigation|next\/link|next-intl|BusinessLogoImage/,
      'BusinessDirectorySsrFacade.tsx must stay server-safe with plain <a> links and server-safe logos'
    );
    assert.match(facadeSrc, /sanitizeMerchantLogoUrl\(/);
    assert.match(facadeSrc, /<BusinessIcon\b[^>]*name="building"/);

    assert.match(
      lazySrc,
      /^['"]use client['"];/,
      'LazyBusinessDirectoryView.tsx must be a client component'
    );
    assert.match(lazySrc, /import\(\s*['"]\.\/BusinessDirectoryView['"]\s*\)/);
    assert.match(lazySrc, /React\.lazy\(/);
    assert.match(lazySrc, /class DirectoryErrorBoundary extends Component/);
    assert.doesNotMatch(lazySrc, /next\/dynamic/);

    const lazyCodeOnly = lazySrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(lazyCodeOnly, /\buseSearchParams\b/);

    const runtimeImports = [
      ...lazySrc.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"];/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react'],
      'LazyBusinessDirectoryView.tsx must only have react as a static runtime import'
    );

    // Ensure facade listeners are detached BEFORE replaying synthetic events.
    const commitIdx = lazySrc.indexOf('function DirectoryMountCommitEffect');
    assert.notEqual(commitIdx, -1);
    const commitSrc = lazySrc.slice(commitIdx);
    const beforeReplayIdx = commitSrc.indexOf('onBeforeReplay();');
    const replayCallIdx = commitSrc.indexOf(
      'replayPendingDirectoryInteraction('
    );
    assert.ok(
      beforeReplayIdx !== -1 &&
        replayCallIdx !== -1 &&
        beforeReplayIdx < replayCallIdx,
      'DirectoryMountCommitEffect must detach facade listeners before replaying pending interactions'
    );
  });

  it('renders SSR-parity markup, a11y landmarks, LCP logo attributes, and @media screen containment without NextIntlClientProvider', async () => {
    const businesses = Array.from({ length: 8 }, (_, idx) => makeBusiness(idx));
    const collectedCardClasses = new Set<string>();

    const expectedVisibleCta: Record<'vi' | 'en', string> = {
      vi: 'Xem hồ sơ & mục liên kết',
      en: 'View profile & related items',
    };

    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(BusinessDirectorySsrFacade, {
          locale,
          initialBusinesses: businesses,
          initialTotal: businesses.length,
          initialQuery: '  VinFast  ',
          initialRoleGroup: 'manufacturer_brand',
        })
      );

      assert.ok(!html.includes('\uFFFD'), `${locale}: zero mojibake`);
      assert.match(html, /data-testid="business-directory-view"/);
      // DOS/Rate#7142: no stacked eyebrow badge before <h1>
      const beforeH1 = html.split('<h1')[0] ?? '';
      assert.equal(
        beforeH1.includes('data-slot="badge"'),
        false,
        `${locale}: /businesses SSR facade must not stack an eyebrow badge above <h1>`
      );
      assert.match(html, /<search aria-label="[^"]+"/);
      assert.match(html, /data-testid="business-directory-search-form"/);
      assert.match(html, /data-testid="business-directory-search-input"/);
      assert.match(html, /value="VinFast"/);
      assert.match(html, /data-testid="business-directory-search-submit"/);
      assert.match(html, /data-testid="business-directory-role-filters"/);
      assert.match(html, /data-testid="business-owner-cta-card"/);
      assert.match(html, /data-testid="business-directory-grid"/);
      assert.match(
        html,
        /<a\b[^>]*data-slot="button"[^>]*href="\/business"|<a\b[^>]*href="\/business"[^>]*data-slot="button"/
      );

      for (const group of ROLE_FILTER_GROUPS) {
        assert.match(
          html,
          new RegExp(`data-testid="business-role-filter-${group.key}"`),
          `${locale}: missing role filter pill ${group.key}`
        );
      }
      assert.match(
        html,
        /aria-pressed="true"[^>]*data-testid="business-role-filter-manufacturer_brand"|data-testid="business-role-filter-manufacturer_brand"[^>]*aria-pressed="true"/
      );
      assert.match(
        html,
        /aria-pressed="false"[^>]*data-testid="business-role-filter-all"|data-testid="business-role-filter-all"[^>]*aria-pressed="false"/
      );

      // WCAG 2.4.4 + 2.5.3 Label in Name on card CTA links.
      const visibleCta = expectedVisibleCta[locale];
      for (const biz of businesses) {
        const card = extractCardBlock(html, biz.slug);
        assert.match(
          card,
          new RegExp(`href="/businesses/${biz.slug}"`),
          `${locale}: card ${biz.slug} must link to /businesses/${biz.slug}`
        );
        const ctaMatch =
          /<a\b([^>]*)><span>([^<]+)<\/span><svg\b/.exec(card) ??
          /<a\b([^>]*)><span>([^<]+)<\/span>/.exec(card);
        assert.ok(ctaMatch, `${locale}: card ${biz.slug} CTA link expected`);
        const ariaLabel = /\baria-label="([^"]+)"/.exec(ctaMatch[1] ?? '')?.[1];
        assert.ok(ariaLabel);
        const decodedAria = ariaLabel.replace(/&amp;/g, '&');
        assert.ok(decodedAria.startsWith(visibleCta));
        assert.ok(decodedAria.includes(biz.name));
      }

      // Card 0: eager + fetchPriority="high" preceding src + layout/style containment.
      const card0 = extractCardBlock(html, businesses[0]!.slug);
      for (const token of extractCardClassTokens(card0)) {
        collectedCardClasses.add(token);
      }
      const img0 = card0.match(/<img\b[^>]*>/)?.[0] ?? '';
      assert.match(img0, /\bloading="eager"/);
      assert.match(img0, /\bfetchpriority="high"/i);
      assert.match(img0, /\bwidth="44"/);
      assert.match(img0, /\bheight="44"/);
      assert.match(img0, /\bobject-contain\b/);
      assert.doesNotMatch(img0, /\bobject-cover\b/);
      const loadIdx = img0.indexOf('loading="eager"');
      const fpIdx = img0.toLowerCase().indexOf('fetchpriority="high"');
      const srcIdx = img0.indexOf('src="https://cdn.rate.vn/');
      assert.ok(loadIdx !== -1 && fpIdx !== -1 && srcIdx !== -1);
      assert.ok(loadIdx < srcIdx && fpIdx < srcIdx);
      assert.ok(card0.includes('[@media_screen]:[contain:layout_style]'));
      assert.equal(card0.includes('content-visibility:auto'), false);

      // Card 1: eager, no fetchPriority, layout/style containment.
      const card1 = extractCardBlock(html, businesses[1]!.slug);
      for (const token of extractCardClassTokens(card1)) {
        collectedCardClasses.add(token);
      }
      const img1 = card1.match(/<img\b[^>]*>/)?.[0] ?? '';
      assert.match(img1, /\bloading="eager"/);
      assert.doesNotMatch(img1, /\bfetchpriority=/i);
      assert.ok(card1.includes('[@media_screen]:[contain:layout_style]'));

      // Cards 2..5: lazy, no fetchPriority, layout/style containment.
      for (let i = 2; i < 6; i += 1) {
        const card = extractCardBlock(html, businesses[i]!.slug);
        for (const token of extractCardClassTokens(card)) {
          collectedCardClasses.add(token);
        }
        const img = card.match(/<img\b[^>]*>/)?.[0] ?? '';
        assert.match(img, /\bloading="lazy"/);
        assert.doesNotMatch(img, /\bfetchpriority=/i);
        assert.ok(card.includes('[@media_screen]:[contain:layout_style]'));
      }

      // Cards 6..7: lazy, @media screen content-visibility: auto + intrinsic block size.
      for (let i = 6; i < businesses.length; i += 1) {
        const card = extractCardBlock(html, businesses[i]!.slug);
        for (const token of extractCardClassTokens(card)) {
          collectedCardClasses.add(token);
        }
        const img = card.match(/<img\b[^>]*>/)?.[0] ?? '';
        assert.match(img, /\bloading="lazy"/);
        assert.doesNotMatch(img, /\bfetchpriority=/i);
        assert.ok(card.includes('[@media_screen]:[content-visibility:auto]'));
        assert.ok(
          card.includes(
            '[@media_screen]:[contain-intrinsic-block-size:auto_260px]'
          )
        );
      }

      // Empty state rendering.
      const emptyHtml = renderToStaticMarkup(
        React.createElement(BusinessDirectorySsrFacade, {
          locale,
          initialBusinesses: [],
          initialTotal: 0,
        })
      );
      assert.match(emptyHtml, /data-testid="business-directory-empty"/);
      assert.doesNotMatch(emptyHtml, /data-testid="business-directory-grid"/);
    }

    // Unsafe or missing logo URLs fail closed to building icon fallback without <img>.
    const unsafeBusinesses = [
      makeBusiness(0, { logo_url: null }),
      makeBusiness(1, { logo_url: 'javascript:alert(1)' }),
      makeBusiness(2, { logo_url: 'http://insecure.example/logo.png' }),
    ];
    const fallbackHtml = renderToStaticMarkup(
      React.createElement(BusinessDirectorySsrFacade, {
        locale: 'en',
        initialBusinesses: unsafeBusinesses,
        initialTotal: unsafeBusinesses.length,
      })
    );
    assert.equal(fallbackHtml.includes('<img'), false);
    assert.equal(
      (fallbackHtml.match(/data-business-logo="fallback"/g) ?? []).length,
      unsafeBusinesses.length
    );
    assert.match(
      fallbackHtml,
      /\/img\/home-icons\.svg\?v=\d+#home-icon-building/
    );

    // Tailwind compiles facade containment rules strictly inside @media screen.
    const tw = require('tailwindcss') as {
      compile: (
        css: string,
        opts: {
          loadStylesheet: (
            id: string,
            base: string
          ) => Promise<{ path: string; base: string; content: string }>;
        }
      ) => Promise<{ build: (candidates: string[]) => string }>;
    };
    const compiler = await tw.compile('@import "tailwindcss/utilities.css";', {
      loadStylesheet: async (id, base) => {
        const resolved = require.resolve(id, { paths: [base || webSrcDir] });
        return {
          path: resolved,
          base: dirname(resolved),
          content: readFileSync(resolved, 'utf8'),
        };
      },
    });
    const css = compiler.build([...collectedCardClasses]);
    assert.match(css, /@media screen\s*\{/);
    assert.match(css, /contain:\s*layout style;/);
    assert.match(css, /content-visibility:\s*auto;/);
    assert.match(css, /contain-intrinsic-block-size:\s*auto 260px;/);
    const withoutMediaScreen = stripAtRuleBlocks(css, '@media screen');
    assert.doesNotMatch(withoutMediaScreen, /content-visibility\s*:/);
    assert.doesNotMatch(withoutMediaScreen, /contain\s*:/);
    assert.doesNotMatch(withoutMediaScreen, /contain-intrinsic-block-size\s*:/);
  });

  it('renders ssrFallback, children, and default aria-busy placeholder cleanly in LazyBusinessDirectoryView SSR', () => {
    const sample = [makeBusiness(0)];
    const withSsrFallback = renderToStaticMarkup(
      React.createElement(LazyBusinessDirectoryView, {
        locale: 'en',
        initialBusinesses: sample,
        initialTotal: 1,
        ssrFallback: React.createElement(BusinessDirectorySsrFacade, {
          locale: 'en',
          initialBusinesses: sample,
          initialTotal: 1,
        }),
      })
    );
    assert.match(
      withSsrFallback,
      /<div data-lazy-section="business-directory-view"><section\b[^>]*data-testid="business-directory-view"/
    );
    assert.match(withSsrFallback, /data-testid="business-card-verified-biz-1"/);

    const defaultFallbackSsr = renderToString(
      React.createElement(LazyBusinessDirectoryView, {
        locale: 'en',
        initialBusinesses: sample,
        initialTotal: 1,
      })
    );
    assert.match(
      defaultFallbackSsr,
      /^<div data-lazy-section="business-directory-view"><section\b[^>]*data-testid="business-directory-view"[^>]*aria-busy="true"><\/section><\/div>$/
    );
  });

  it('detects any query parameter via hasDirectoryQuerySearch (including invalid params) while keeping clean URLs idle', () => {
    for (const clean of ['', '?', '   ', null, undefined, 42, {}]) {
      assert.equal(
        hasDirectoryQuerySearch(clean),
        false,
        `Expected false for clean search ${String(clean)}`
      );
    }

    for (const nonEmpty of [
      '?q=vinfast',
      '?role=brand',
      '?role=invalid_role&q=',
      '?q=',
      '?utm_source=google',
      '?a',
      'role=seller_distributor',
    ]) {
      assert.equal(
        hasDirectoryQuerySearch(nonEmpty),
        true,
        `Expected true for non-empty search ${nonEmpty}`
      );
    }
  });

  it('detects only valid directory control testIds and rejects cards, links, or injection strings', () => {
    const makeEl = (
      testId: string | null,
      parentTestId: string | null = null
    ) =>
      ({
        getAttribute(name: string) {
          return name === 'data-testid' ? testId : null;
        },
        closest(selector: string) {
          if (selector.includes('business-directory-search-') && parentTestId) {
            return {
              getAttribute(name: string) {
                return name === 'data-testid' ? parentTestId : null;
              },
            };
          }
          return null;
        },
      }) as unknown as EventTarget;

    assert.equal(
      detectDirectoryControlTestId(makeEl('business-directory-search-input')),
      'business-directory-search-input'
    );
    assert.equal(
      detectDirectoryControlTestId(
        makeEl(null, 'business-directory-search-submit')
      ),
      'business-directory-search-submit'
    );
    for (const group of ROLE_FILTER_GROUPS) {
      assert.equal(
        detectDirectoryControlTestId(
          makeEl(null, `business-role-filter-${group.key}`)
        ),
        `business-role-filter-${group.key}`
      );
    }
    assert.equal(
      detectDirectoryControlTestId(makeEl('business-card-cellphones-com-vn')),
      null
    );
    assert.equal(
      detectDirectoryControlTestId(makeEl('business-owner-cta-card')),
      null
    );
    assert.equal(
      detectDirectoryControlTestId(
        makeEl('business-role-filter-all"][onclick="x')
      ),
      null
    );
    assert.equal(detectDirectoryControlTestId(null), null);
  });

  it('observes directory controls, prevents mid-press unmount, captures pending interactions, and ignores card links', () => {
    const originalWindow = globalThis.window;
    const { mockWindow, listeners: windowListeners } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    const containerListeners = new Map<string, Set<EventListener>>();
    const searchInputEl = {
      value: 'cellphones.com.vn',
      selectionStart: 5,
      selectionEnd: 5,
    };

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
      querySelector(selector: string) {
        if (selector === '[data-testid="business-directory-search-input"]') {
          return searchInputEl;
        }
        return null;
      },
    } as unknown as HTMLElement;

    const dispatch = (
      map: Map<string, Set<EventListener>>,
      type: string,
      event: unknown
    ) => {
      for (const listener of [...(map.get(type) ?? [])]) {
        listener(event as Event);
      }
    };

    const controlTarget = (
      testId: string,
      extra: Record<string, unknown> = {}
    ) =>
      ({
        ...extra,
        getAttribute: (name: string) =>
          name === 'data-testid' ? testId : null,
        closest: (selector: string) => {
          if (selector.includes('business-directory-search-')) {
            return {
              getAttribute: (name: string) =>
                name === 'data-testid' ? testId : null,
              closest: () => ({}),
            };
          }
          return null;
        },
      }) as unknown as EventTarget;

    const clearButtonTarget = {
      getAttribute: () => null,
      closest: (selector: string) => {
        if (selector === 'button[type="button"]') {
          return {
            getAttribute: () => null,
            closest: (inner: string) =>
              inner === '[data-testid="business-directory-search-form"]'
                ? {}
                : null,
          };
        }
        if (selector.includes('business-directory-search-form')) {
          return {};
        }
        return null;
      },
    } as unknown as EventTarget;

    const cardLinkTarget = {
      getAttribute: () => null,
      closest: () => null,
    } as unknown as EventTarget;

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

      // Clicking a business card link does not hydrate or capture anything.
      dispatch(containerListeners, 'pointerdown', { target: cardLinkTarget });
      dispatch(containerListeners, 'click', { target: cardLinkTarget });
      assert.equal(preloads, 0);
      assert.equal(mounts, 0);
      assert.deepEqual(pointerStates, []);

      // Pointer press -> focusin -> click on a role filter pill captures roleTestId
      // before releasing pointerDownActive.
      const roleTarget = controlTarget('business-role-filter-service_provider');
      dispatch(containerListeners, 'pointerdown', { target: roleTarget });
      assert.equal(preloads, 1);
      assert.deepEqual(pointerStates, [true]);

      dispatch(containerListeners, 'focusin', { target: roleTarget });
      assert.equal(
        pending.focusTestId,
        'business-role-filter-service_provider'
      );

      dispatch(containerListeners, 'click', { target: roleTarget });
      assert.equal(pending.roleTestId, 'business-role-filter-service_provider');
      assert.deepEqual(pointerStates, [true, false]);
      assert.ok(mounts >= 1);

      // Typing in search input + form submit captures query and calls preventDefault.
      const inputTarget = controlTarget('business-directory-search-input', {
        value: 'fptshop.com.vn',
        selectionStart: 14,
        selectionEnd: 14,
      });
      dispatch(containerListeners, 'input', { target: inputTarget });
      assert.equal(pending.query, 'fptshop.com.vn');
      assert.equal(pending.selectionStart, 14);
      assert.equal(pending.selectionEnd, 14);

      let submitPrevented = false;
      dispatch(containerListeners, 'submit', {
        target: controlTarget('business-directory-search-form'),
        preventDefault: () => {
          submitPrevented = true;
        },
      });
      assert.equal(submitPrevented, true);
      assert.equal(pending.submitSearch, true);
      assert.equal(pending.query, 'cellphones.com.vn');

      // Clicking clear search button sets clearSearch and clears pending submit.
      dispatch(containerListeners, 'click', { target: clearButtonTarget });
      assert.equal(pending.clearSearch, true);
      assert.equal(pending.submitSearch, false);
      assert.equal(pending.query, null);

      cleanup();
      assert.equal(windowListeners.get('pointerup')?.size ?? 0, 0);
      assert.equal(windowListeners.get('pointercancel')?.size ?? 0, 0);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('replays pending search query, role click, clear search, and focus restoration onto committed DOM', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const events: string[] = [];
    let inputValue = '';
    let selectionRange: [number, number] | null = null;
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
      focus() {
        events.push('focus:input');
      },
      setSelectionRange(start: number, end: number) {
        selectionRange = [start, end];
      },
    };
    const roleBtn = {
      click() {
        events.push('click:role');
      },
      focus() {
        events.push('focus:role');
      },
    };
    const submitBtn = {
      click() {
        events.push('click:submit');
      },
    };
    const clearBtn = {
      click() {
        events.push('click:clear');
      },
    };

    const fakeContainer = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector === '[data-testid="business-directory-search-input"]') {
          return searchInput;
        }
        if (
          selector === '[data-testid="business-role-filter-seller_distributor"]'
        ) {
          return roleBtn;
        }
        if (selector === '[data-testid="business-directory-search-submit"]') {
          return submitBtn;
        }
        if (
          selector ===
          '[data-testid="business-directory-search-form"] button[type="button"]'
        ) {
          return clearBtn;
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
      const pending = createEmptyPendingDirectoryInteraction();
      pending.query = 'vinfastauto.com';
      pending.selectionStart = 7;
      pending.selectionEnd = 7;
      pending.submitSearch = true;
      pending.focusTestId = 'business-directory-search-input';

      const cancel = replayPendingDirectoryInteraction(fakeContainer, pending);
      assert.equal(pending.query, null);
      assert.equal(pending.submitSearch, false);
      assert.equal(inputValue, 'vinfastauto.com');
      assert.deepEqual(selectionRange, [7, 7]);
      assert.ok(events.includes('dispatch:input'));
      assert.ok(events.includes('focus:input'));
      // Deferred submit waits a macrotask after query update.
      assert.equal(events.includes('click:submit'), false);
      t.mock.timers.runAll();
      assert.ok(events.includes('click:submit'));
      cancel();

      // Direct role pill click without query edit fires synchronously.
      events.length = 0;
      pending.roleTestId = 'business-role-filter-seller_distributor';
      replayPendingDirectoryInteraction(fakeContainer, pending);
      assert.deepEqual(events, ['click:role']);

      // When both roleTestId and submitSearch are captured, skip redundant submit click.
      events.length = 0;
      pending.roleTestId = 'business-role-filter-seller_distributor';
      pending.submitSearch = true;
      const cancelCombined = replayPendingDirectoryInteraction(
        fakeContainer,
        pending
      );
      t.mock.timers.runAll();
      assert.deepEqual(events, ['click:role']);
      cancelCombined();

      // Returning cleanup cancels deferred submit timer when unmounted early.
      events.length = 0;
      inputValue = '';
      pending.query = 'fptshop.com.vn';
      pending.submitSearch = true;
      const cancelEarly = replayPendingDirectoryInteraction(
        fakeContainer,
        pending
      );
      cancelEarly();
      t.mock.timers.runAll();
      assert.equal(events.includes('click:submit'), false);

      // Disconnected container no-ops safely and still drains pending state.
      events.length = 0;
      pending.roleTestId = 'business-role-filter-seller_distributor';
      const disconnectedContainer = {
        ...fakeContainer,
        isConnected: false,
      } as unknown as HTMLElement;
      replayPendingDirectoryInteraction(disconnectedContainer, pending);
      assert.equal(pending.roleTestId, null);
      assert.deepEqual(events, []);

      // Clear search replays clear button click.
      events.length = 0;
      pending.clearSearch = true;
      replayPendingDirectoryInteraction(fakeContainer, pending);
      assert.deepEqual(events, ['click:clear']);
    } finally {
      (globalThis as unknown as { document: typeof originalDoc }).document =
        originalDoc;
    }
  });

  it('degrades pending search submit to native GET form.submit() when chunk load fails', () => {
    let submitted = 0;
    const searchInput = { value: '' };
    const formEl = {
      submit() {
        submitted += 1;
      },
    };
    const container = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector === '[data-testid="business-directory-search-form"]') {
          return formEl;
        }
        if (selector === '[data-testid="business-directory-search-input"]') {
          return searchInput;
        }
        return null;
      },
    } as unknown as HTMLElement;

    const pending = createEmptyPendingDirectoryInteraction();
    assert.equal(fallbackSubmitDirectoryForm(container, pending), false);
    assert.equal(submitted, 0);

    pending.query = 'cellphones.com.vn';
    pending.submitSearch = true;
    assert.equal(fallbackSubmitDirectoryForm(container, pending), true);
    assert.equal(submitted, 1);
    assert.equal(searchInput.value, 'cellphones.com.vn');
    assert.equal(pending.submitSearch, false);
    assert.equal(pending.query, null);

    // Disconnected container skips native submit and clears submitSearch.
    pending.submitSearch = true;
    const disconnected = {
      ...container,
      isConnected: false,
    } as unknown as HTMLElement;
    assert.equal(fallbackSubmitDirectoryForm(disconnected, pending), false);
    assert.equal(pending.submitSearch, false);
    assert.equal(submitted, 1);
  });

  it('observes popstate and beforeprint once and cleans up idempotently', () => {
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let printMounts = 0;
      const stopPrint = observeBeforePrintMount(() => {
        printMounts += 1;
      });
      for (const fn of [...(listeners.get('beforeprint') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(printMounts, 1);
      assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
      stopPrint();

      let popMounts = 0;
      const stopPop = observePopStateMount(() => {
        popMounts += 1;
      });
      for (const fn of [...(listeners.get('popstate') ?? [])]) {
        fn({} as Event);
      }
      assert.equal(popMounts, 1);
      assert.equal(listeners.get('popstate')?.size ?? 0, 0);
      stopPop();
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('enforces strict source hygiene across all new and edited files', () => {
    for (const [label, src] of [
      ['BusinessDirectorySsrFacade.tsx', facadeSrc],
      ['LazyBusinessDirectoryView.tsx', lazySrc],
      ['businesses/page.tsx', pageSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em/en-dashes`
      );
      assert.doesNotMatch(
        src,
        /\blocalStorage\b|\bsessionStorage\b/,
        `${label} must not touch Web Storage`
      );
      assert.doesNotMatch(
        src,
        /\bconsole\.(?:log|debug|info|warn|error)\b/,
        `${label} must not log to console`
      );
      assert.doesNotMatch(
        src,
        /role="dialog"|aria-modal="true"/,
        `${label} must not use role="dialog"`
      );
      assert.doesNotMatch(
        src,
        /<select[\s>]/,
        `${label} must not render raw <select>`
      );
      assert.doesNotMatch(
        src,
        /object-cover/,
        `${label} must not use object-cover`
      );
      assert.doesNotMatch(
        src,
        /\/10(?:\.0)?\b|\bout of 10\b|thang 10/i,
        `${label} must keep 5-star ratings only`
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
