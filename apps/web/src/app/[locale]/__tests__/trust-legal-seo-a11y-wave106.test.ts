import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { SITE_URL } from '@/lib/seo';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const testFilePath = fileURLToPath(import.meta.url);

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const MESSAGES_BY_LOCALE: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-trust-legal-seo-a11y-wave106',
};

function readSrc(relPath: string): string {
  return readFileSync(join(webSrcDir, relPath), 'utf8');
}

async function resolveAsyncTree(
  node: React.ReactNode
): Promise<React.ReactNode> {
  if (node == null || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return Promise.all(node.map((child) => resolveAsyncTree(child)));
  }
  if (!React.isValidElement(node)) return node;
  const el = node as React.ReactElement<{ children?: React.ReactNode }>;
  if (
    typeof el.type === 'function' &&
    el.type.constructor?.name === 'AsyncFunction'
  ) {
    const rendered = await (
      el.type as (props: unknown) => Promise<React.ReactNode>
    )(el.props);
    return resolveAsyncTree(rendered);
  }
  if (el.props && 'children' in el.props && el.props.children !== undefined) {
    const resolvedChildren = await resolveAsyncTree(el.props.children);
    return Array.isArray(resolvedChildren)
      ? React.cloneElement(el, undefined, ...resolvedChildren)
      : React.cloneElement(el, undefined, resolvedChildren);
  }
  return el;
}

function extractJsonLdPayloads(html: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const re =
    /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
  for (const match of html.matchAll(re)) {
    const raw = match[1]?.trim();
    if (raw) {
      out.push(JSON.parse(raw) as Record<string, unknown>);
    }
  }
  return out;
}

function assertNoNestedContext(node: unknown, label: string): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      assertNoNestedContext(node[i], `${label}[${i}]`);
    }
    return;
  }
  const rec = node as Record<string, unknown>;
  assert.equal('@context' in rec, false, `${label}: nested @context forbidden`);
  for (const [k, v] of Object.entries(rec)) {
    assertNoNestedContext(v, `${label}.${k}`);
  }
}

function extractHeadingLevels(html: string): number[] {
  const levels: number[] = [];
  for (const m of html.matchAll(/<h([1-6])\b/gi)) {
    levels.push(Number(m[1]));
  }
  return levels;
}

function assertValidHeadingOutline(levels: number[], label: string): void {
  assert.ok(levels.length > 0, `${label}: expected rendered headings`);
  assert.equal(levels[0], 1, `${label}: first heading must be h1`);
  for (let i = 1; i < levels.length; i += 1) {
    const prev = levels[i - 1]!;
    const curr = levels[i]!;
    assert.ok(
      curr <= prev + 1,
      `${label}: invalid heading jump h${prev} -> h${curr} (${levels.join(', ')})`
    );
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'");
}

function assertSpeakableSelectorsMatchDom(
  html: string,
  selectors: readonly string[],
  label: string
): void {
  const heroMatch = html.match(
    /<section\b[^>]*class="[^"]*\bhero-banner\b[^"]*"[^>]*>[\s\S]*?<\/section>/
  );
  const benchmarkMatch = html.match(
    /<section\b[^>]*id="automated-benchmark"[^>]*>[\s\S]*?<\/section>/
  );

  for (const selector of selectors) {
    if (selector === 'h1') {
      assert.match(html, /<h1\b/, `${label}: missing DOM element for "h1"`);
    } else if (selector === '.hero-banner p') {
      assert.ok(heroMatch, `${label}: missing .hero-banner section`);
      assert.match(
        heroMatch[0],
        /<p\b/,
        `${label}: missing <p> inside .hero-banner for ".hero-banner p"`
      );
    } else if (selector === '#automated-benchmark h2') {
      assert.ok(
        benchmarkMatch,
        `${label}: missing #automated-benchmark section`
      );
      assert.match(
        benchmarkMatch[0],
        /<h2\b/,
        `${label}: missing <h2> inside #automated-benchmark`
      );
    } else if (selector === '#automated-benchmark p') {
      assert.ok(
        benchmarkMatch,
        `${label}: missing #automated-benchmark section`
      );
      assert.match(
        benchmarkMatch[0],
        /<p\b/,
        `${label}: missing <p> inside #automated-benchmark`
      );
    } else if (selector.startsWith('.')) {
      const cls = selector.slice(1);
      assert.match(
        html,
        new RegExp(`class="[^"]*\\b${cls}\\b[^"]*"`),
        `${label}: missing DOM element for "${selector}"`
      );
    } else {
      assert.fail(`${label}: unhandled Speakable selector "${selector}"`);
    }
  }
}

describe('Wave 106: Trust and Legal E-E-A-T breadcrumbs, Speakable, dateModified, heading outline, and 44px mobile targets (DOS/Rate#4801)', () => {
  it('renders visible breadcrumbs matching BreadcrumbList JSON-LD, Speakable, dateModified, #organization linking, heading outline, and 44px mobile targets across all 6 Trust and Legal routes', async () => {
    let activeLocale: Locale = 'vi';
    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css') || req.endsWith('.scss')) return {};
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: (loc: string) => {
            activeLocale = loc === 'en' ? 'en' : 'vi';
          },
          getTranslations: async (opts?: {
            locale?: string;
            namespace?: string;
          }) => {
            const safeLocale: Locale =
              (opts?.locale ?? activeLocale) === 'en' ? 'en' : 'vi';
            return createTranslator({
              locale: safeLocale,
              messages: MESSAGES_BY_LOCALE[safeLocale],
              namespace: opts?.namespace as never,
            });
          },
        };
      }
      if (
        req === '../components/page-shell' ||
        req.endsWith('/components/page-shell')
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('main', { id: 'main-content' }, children),
        };
      }
      if (req === '@/components/providers/ClientMessages') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement(
              IntlProvider,
              {
                locale: activeLocale,
                timeZone: 'Asia/Ho_Chi_Minh',
                messages: MESSAGES_BY_LOCALE[activeLocale],
              },
              children
            ),
        };
      }
      if (req === '@/components/elementary/ScrollReadingProgress') {
        return { __esModule: true, default: () => null };
      }
      if (req === '@/components/home/HeroSearchInspector') {
        return {
          __esModule: true,
          default: () =>
            React.createElement('div', {
              'data-testid': 'mock-hero-search-inspector',
            }),
        };
      }
      if (req === '@/lib/navigation') {
        return {
          Link: ({
            href,
            prefetch: _prefetch,
            children,
            ...rest
          }: {
            href: string;
            prefetch?: boolean | null;
            children?: React.ReactNode;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedMasterProducts: async () => [],
          getCachedMerchantsList: async () => [],
          getCachedRatePlatformStats: async () => ({
            masterProductsCount: 420,
            priceObservationsCount: 15800,
            authenticRatioPct: 94.2,
            merchantsCount: 22,
            totalReviewsCount: 3100,
            categoriesWithCounts: [
              { slug: 'smartphones', productCount: 120 },
              { slug: 'laptops', productCount: 80 },
            ],
          }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const loadPageMod = (relPath: string) =>
        import(`${relPath}?test4801=1`) as Promise<{
          default: (p: {
            params: Promise<{ locale: string }>;
          }) => Promise<React.ReactElement>;
        }>;
      const [
        aboutMod,
        methodologyMod,
        faqMod,
        contactMod,
        privacyMod,
        termsMod,
      ] = await Promise.all([
        loadPageMod('../about-us/page'),
        loadPageMod('../methodology/page'),
        loadPageMod('../faq/page'),
        loadPageMod('../contact-us/page'),
        loadPageMod('../privacy-policy/page'),
        loadPageMod('../terms/page'),
      ]);

      const routeSpecs = [
        {
          path: '/about-us',
          pageType: 'AboutPage',
          Page: aboutMod.default,
          expectedSpeakable: ['h1', '.hero-banner p'],
          expectOrgMainEntity: true,
          strictH2OnlyAfterH1: false,
        },
        {
          path: '/methodology',
          pageType: 'WebPage',
          Page: methodologyMod.default,
          expectedSpeakable: [
            'h1',
            '.hero-banner p',
            '#automated-benchmark h2',
            '#automated-benchmark p',
          ],
          expectOrgMainEntity: false,
          strictH2OnlyAfterH1: false,
        },
        {
          path: '/faq',
          pageType: 'FAQPage',
          Page: faqMod.default,
          expectedSpeakable: ['h1', '.rate-faq-question', '.rate-faq-answer'],
          expectOrgMainEntity: false,
          strictH2OnlyAfterH1: false,
        },
        {
          path: '/contact-us',
          pageType: 'ContactPage',
          Page: contactMod.default,
          expectedSpeakable: ['h1', '.hero-banner p'],
          expectOrgMainEntity: true,
          strictH2OnlyAfterH1: false,
        },
        {
          path: '/privacy-policy',
          pageType: 'WebPage',
          Page: privacyMod.default,
          expectedSpeakable: ['h1', '.hero-banner p'],
          expectOrgMainEntity: false,
          strictH2OnlyAfterH1: true,
        },
        {
          path: '/terms',
          pageType: 'WebPage',
          Page: termsMod.default,
          expectedSpeakable: ['h1', '.hero-banner p'],
          expectOrgMainEntity: false,
          strictH2OnlyAfterH1: true,
        },
      ] as const;

      for (const locale of LOCALES) {
        const expectedAriaLabel = locale === 'vi' ? 'Đường dẫn' : 'Breadcrumb';

        for (const spec of routeSpecs) {
          activeLocale = locale;
          const label = `${spec.path} (${locale})`;
          const rawEl = await spec.Page({
            params: Promise.resolve({ locale }),
          });
          const resolvedEl = await resolveAsyncTree(rawEl);
          const html = renderToStaticMarkup(
            React.createElement(
              AppRouterContext.Provider,
              { value: mockRouter },
              resolvedEl
            )
          );

          // 1. JSON-LD graph, BreadcrumbList, dateModified, Speakable, and #organization linking
          const payloads = extractJsonLdPayloads(html);
          assert.equal(
            payloads.length,
            1,
            `${label}: expected exactly 1 JSON-LD script`
          );
          const doc = payloads[0]!;
          assert.equal(doc['@context'], 'https://schema.org');
          const graph = doc['@graph'] as Array<Record<string, unknown>>;
          assert.ok(Array.isArray(graph), `${label}: expected @graph array`);
          for (let i = 0; i < graph.length; i += 1) {
            assertNoNestedContext(graph[i], `${label} @graph[${i}]`);
          }

          const breadcrumbNode = graph.find(
            (n) => n['@type'] === 'BreadcrumbList'
          );
          assert.ok(breadcrumbNode, `${label}: missing BreadcrumbList node`);
          const crumbItems = breadcrumbNode.itemListElement as Array<
            Record<string, unknown>
          >;
          assert.equal(
            crumbItems.length,
            2,
            `${label}: expected 2 breadcrumb items`
          );
          assert.equal(crumbItems[0]!.item, SITE_URL);
          assert.equal(crumbItems[1]!.item, `${SITE_URL}${spec.path}`);

          const pageNode = graph.find((n) => n['@type'] === spec.pageType);
          assert.ok(pageNode, `${label}: missing ${spec.pageType} node`);
          assert.equal(
            pageNode.dateModified,
            `${STATIC_PAGE_LAST_MODIFIED[spec.path]}T00:00:00.000Z`,
            `${label}: dateModified must match STATIC_PAGE_LAST_MODIFIED`
          );
          assert.deepEqual(
            pageNode.speakable,
            {
              '@type': 'SpeakableSpecification',
              cssSelector: [...spec.expectedSpeakable],
            },
            `${label}: SpeakableSpecification mismatch`
          );
          assertSpeakableSelectorsMatchDom(html, spec.expectedSpeakable, label);

          if (spec.expectOrgMainEntity) {
            assert.deepEqual(
              pageNode.mainEntity,
              {
                '@type': 'Organization',
                '@id': `${SITE_URL}/#organization`,
                name: 'Rate',
                url: SITE_URL,
              },
              `${label}: must link mainEntity to typed #organization ref`
            );
          }

          // 2. Visible <nav data-testid="breadcrumb"> matching BreadcrumbList JSON-LD
          const navMatch = html.match(
            /<nav\b[^>]*data-testid="breadcrumb"[^>]*>[\s\S]*?<\/nav>/
          );
          assert.ok(
            navMatch,
            `${label}: missing visible <nav data-testid="breadcrumb">`
          );
          const navHtml = navMatch[0];
          assert.ok(
            navHtml.includes(`aria-label="${expectedAriaLabel}"`),
            `${label}: breadcrumb nav must set aria-label="${expectedAriaLabel}"`
          );

          const homeAnchorMatch = navHtml.match(
            /<a\b[^>]*href="\/"[^>]*>([\s\S]*?)<\/a>/
          );
          assert.ok(homeAnchorMatch, `${label}: missing Home breadcrumb link`);
          assert.match(
            homeAnchorMatch[0],
            /class="[^"]*\binline-flex\b[^"]*min-h-\[44px\][^"]*\bitems-center\b[^"]*sm:min-h-\[24px\][^"]*\blg:min-h-0\b[^"]*"/,
            `${label}: Home breadcrumb link must have responsive 44px mobile touch target`
          );
          assert.equal(
            decodeHtmlEntities(homeAnchorMatch[1]!.trim()),
            crumbItems[0]!.name,
            `${label}: visible Home breadcrumb text must match JSON-LD`
          );

          const leafMatch = navHtml.match(
            /<li\b[^>]*aria-current="page"[^>]*>([\s\S]*?)<\/li>/
          );
          assert.ok(leafMatch, `${label}: missing aria-current="page" leaf`);
          assert.equal(
            decodeHtmlEntities(leafMatch[1]!.trim()),
            crumbItems[1]!.name,
            `${label}: visible current breadcrumb leaf must match JSON-LD`
          );

          // 3. Heading outline integrity
          const headings = extractHeadingLevels(html);
          assertValidHeadingOutline(headings, label);
          if (spec.strictH2OnlyAfterH1) {
            assert.equal(
              headings.includes(3),
              false,
              `${label}: sidebar headings must be promoted from h3 to h2 (${headings.join(', ')})`
            );
            const sidebarH2Count = headings.filter((h) => h === 2).length;
            assert.ok(
              sidebarH2Count >= (spec.path === '/privacy-policy' ? 11 : 7),
              `${label}: expected legal clauses plus 2 sidebar h2 headings, got ${sidebarH2Count}`
            );
          }

          // 4. Route-specific 44px mobile touch targets with sm: desktop density overrides
          if (spec.path === '/about-us') {
            for (const href of ['/smartphones', '/developers']) {
              const btn = html.match(
                new RegExp(`<a\\b[^>]*href="${href}"[^>]*>`)
              )?.[0];
              assert.ok(btn, `${label}: missing CTA link ${href}`);
              assert.match(
                btn,
                /min-h-\[44px\][^"]*sm:min-h-10/,
                `${label}: CTA ${href} must enforce 44px mobile height with sm:min-h-10`
              );
            }
            for (const href of ['/compare', '/watchlist', '/merchants']) {
              const pillarLink = html.match(
                new RegExp(`<a\\b[^>]*href="${href}"[^>]*>`)
              )?.[0];
              assert.ok(pillarLink, `${label}: missing pillar link ${href}`);
              assert.match(
                pillarLink,
                /inline-flex min-h-\[44px\] items-center[^"]*sm:min-h-\[24px\]/,
                `${label}: pillar link ${href} must enforce 44px mobile height`
              );
            }
            for (const href of ['/laptops', '/tablets', '/faq']) {
              const quickLink = html.match(
                new RegExp(`<a\\b[^>]*href="${href}"[^>]*>`)
              )?.[0];
              assert.ok(quickLink, `${label}: missing quick link ${href}`);
              assert.match(
                quickLink,
                /min-h-\[44px\][^"]*sm:min-h-10/,
                `${label}: quick link ${href} must enforce 44px mobile height`
              );
            }
          }

          if (spec.path === '/methodology') {
            const benchLinks = [
              ...html.matchAll(/<a\b[^>]*href="\/reviewers\/[^"]+"[^>]*>/g),
            ];
            assert.equal(
              benchLinks.length,
              8,
              `${label}: expected 8 automated benchmark links`
            );
            for (const match of benchLinks) {
              assert.match(
                match[0],
                /inline-flex min-h-\[44px\] items-center[^"]*sm:min-h-\[24px\]/,
                `${label}: benchmark link must enforce 44px mobile touch target`
              );
            }
          }

          if (spec.path === '/faq') {
            for (const href of ['/developers', '/contact-us']) {
              const btn = html.match(
                new RegExp(`<a\\b[^>]*href="${href}"[^>]*>`)
              )?.[0];
              assert.ok(btn, `${label}: missing CTA ${href}`);
              assert.match(
                btn,
                /min-h-\[44px\][^"]*sm:min-h-10/,
                `${label}: CTA ${href} must enforce 44px mobile touch target`
              );
            }
          }

          if (spec.path === '/contact-us') {
            const inspectBtn = html.match(
              /<a\b[^>]*href="\/inspect\?q="[^>]*>/
            )?.[0];
            assert.ok(inspectBtn, `${label}: missing /inspect?q= button`);
            assert.match(
              inspectBtn,
              /min-h-\[44px\][^"]*sm:min-h-9/,
              `${label}: quarantine inspect CTA must enforce 44px mobile height with sm:min-h-9`
            );
            const submitBtn = html.match(
              /<button\b[^>]*type="submit"[^>]*>/
            )?.[0];
            assert.ok(submitBtn, `${label}: missing quarantine submit button`);
            assert.match(
              submitBtn,
              /min-h-\[44px\][^"]*sm:min-h-10/,
              `${label}: quarantine submit button must enforce 44px mobile height`
            );
            for (const href of [
              '/smartphones',
              '/merchants',
              'https://github.com/DOS/Rate/issues',
              '/developers',
              '/faq',
            ]) {
              const escapedHref = href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const btn = html.match(
                new RegExp(`<a\\b[^>]*href="${escapedHref}"[^>]*>`)
              )?.[0];
              assert.ok(btn, `${label}: missing contact CTA ${href}`);
              assert.match(
                btn,
                /min-h-\[44px\][^"]*sm:min-h-10/,
                `${label}: contact CTA ${href} must enforce 44px mobile height`
              );
            }
          }

          if (spec.path === '/privacy-policy') {
            for (const href of ['/developers', '/contact-us']) {
              const btn = html.match(
                new RegExp(`<a\\b[^>]*href="${href}"[^>]*>`)
              )?.[0];
              assert.ok(btn, `${label}: missing sidebar CTA ${href}`);
              assert.match(
                btn,
                /min-h-\[44px\][^"]*sm:min-h-10/,
                `${label}: sidebar CTA ${href} must enforce 44px mobile height`
              );
            }
          }

          if (spec.path === '/terms') {
            for (const href of ['/privacy-policy', '/contact-us']) {
              const btn = html.match(
                new RegExp(`<a\\b[^>]*href="${href}"[^>]*>`)
              )?.[0];
              assert.ok(btn, `${label}: missing sidebar CTA ${href}`);
              assert.match(
                btn,
                /min-h-\[44px\][^"]*sm:min-h-10/,
                `${label}: sidebar CTA ${href} must enforce 44px mobile height`
              );
            }
          }

          // 5. No /10 ratings or em-dashes in rendered output
          assert.equal(
            /\d\/10\b/.test(html),
            false,
            `${label}: rendered HTML/JSON-LD must never include /10 ratings`
          );
          assert.equal(
            /[\u2013\u2014]/.test(html),
            false,
            `${label}: rendered HTML must never include em-dashes or en-dashes`
          );
        }
      }
    } finally {
      mod._load = origLoad;
    }
  });

  it('preserves strict ASCII dashes, 5-star ratings, and zero DOS Labs across all #4801 scoped files', () => {
    const scopedFiles = [
      'app/[locale]/about-us/page.tsx',
      'app/[locale]/methodology/page.tsx',
      'app/[locale]/faq/page.tsx',
      'app/[locale]/contact-us/page.tsx',
      'app/[locale]/privacy-policy/page.tsx',
      'app/[locale]/terms/page.tsx',
      'components/contact/CommunityQuarantineSubmitForm.tsx',
    ];
    for (const rel of scopedFiles) {
      const src = readSrc(rel);
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
      assert.equal(
        /\bDOS Labs\b/i.test(src),
        false,
        `${rel} must not contain DOS Labs`
      );
      assert.equal(
        /\d\/10\b/.test(src),
        false,
        `${rel} must not contain /10 ratings`
      );
    }

    const selfSrc = readFileSync(testFilePath, 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(selfSrc),
      false,
      'trust-legal-seo-a11y-wave106.test.ts must contain zero em-dashes or en-dashes'
    );
  });
});
