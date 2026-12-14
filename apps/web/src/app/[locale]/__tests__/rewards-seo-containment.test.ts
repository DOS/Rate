import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator } from 'next-intl';
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  SHARE_IMAGE,
  SITE_URL,
  buildRobotsMetadata,
  fitDescription,
  fitTitle,
} from '@/lib/seo';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const localeDir = join(testDir, '..');
const webSrcDir = join(localeDir, '..', '..');
const rewardsPagePath = join(localeDir, 'rewards/page.tsx');
const rewardsCssPath = join(
  webSrcDir,
  'components/rewards/RewardsHub.module.css'
);

const LOCALES = ['vi', 'en', 'cs'] as const;
type Locale = (typeof LOCALES)[number];

const OG_LOCALE_BY_LANG: Readonly<Record<Locale, string>> = {
  vi: 'vi_VN',
  en: 'en_US',
  cs: 'cs_CZ',
};

const MESSAGES_BY_LOCALE: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
};

function extractJsonLdScripts(html: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  const regex = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;
  let match = regex.exec(html);
  while (match !== null) {
    results.push(JSON.parse(match[1]!) as Record<string, unknown>);
    match = regex.exec(html);
  }
  return results;
}

function extractBalancedMediaBlocks(
  css: string,
  mediaQueryRe: RegExp
): string[] {
  const blocks: string[] = [];
  const regex = new RegExp(mediaQueryRe.source, mediaQueryRe.flags);
  let match = regex.exec(css);
  while (match !== null) {
    const start = match.index;
    const openBrace = css.indexOf('{', start);
    if (openBrace === -1) break;
    let depth = 0;
    let end = -1;
    for (let i = openBrace; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end === -1) break;
    blocks.push(css.slice(start, end));
    regex.lastIndex = end;
    match = regex.exec(css);
  }
  return blocks;
}

function assertCleanGraph(
  doc: Record<string, unknown>,
  label: string
): Array<Record<string, unknown>> {
  assert.equal(
    doc['@context'],
    'https://schema.org',
    `${label}: root @context must be https://schema.org`
  );
  const graph = doc['@graph'];
  assert.ok(Array.isArray(graph), `${label}: @graph must be an array`);
  for (const node of graph) {
    assert.ok(
      node && typeof node === 'object',
      `${label}: @graph entry must be an object`
    );
    assert.equal(
      '@context' in (node as Record<string, unknown>),
      false,
      `${label}: @graph node must not declare nested @context`
    );
  }
  const serialized = JSON.stringify(doc);
  assert.equal(
    serialized.includes('/10'),
    false,
    `${label}: JSON-LD must not contain /10 ratings`
  );
  assert.equal(
    /[\u2013\u2014]/.test(serialized),
    false,
    `${label}: JSON-LD must not contain em-dashes or en-dashes`
  );
  assert.equal(
    /https:\/\/rate\.vn\/(?:vi|en|cs)\//i.test(serialized),
    false,
    `${label}: JSON-LD URLs must stay cookie-only without /vi/, /en/, or /cs/ prefixes`
  );
  return graph as Array<Record<string, unknown>>;
}

describe('/rewards SEO parity and @media screen containment (DOS/Rate#3968)', () => {
  it('preserves ISR revalidate=60, avoids dynamic headers/cookies, and contains zero dashes or /10 in source', () => {
    const pageSrc = readFileSync(rewardsPagePath, 'utf8');
    const cssSrc = readFileSync(rewardsCssPath, 'utf8');

    assert.match(
      pageSrc,
      /export\s+const\s+revalidate\s*=\s*60\s*;/,
      'rewards/page.tsx must keep export const revalidate = 60;'
    );
    assert.doesNotMatch(
      pageSrc,
      /\b(?:headers|cookies)\s*\(/,
      'rewards/page.tsx must not call dynamic headers() or cookies()'
    );
    assert.doesNotMatch(
      pageSrc,
      /from\s+['"]next\/headers['"]/,
      'rewards/page.tsx must not import next/headers'
    );
    assert.doesNotMatch(
      pageSrc,
      /(?:SITE_URL|rate\.vn)\}?\/(?:vi|en|cs|\$\{[^}]*locale[^}]*\})\//i,
      'rewards/page.tsx must not emit locale-prefixed canonical URLs'
    );

    for (const [name, src] of [
      ['rewards/page.tsx', pageSrc],
      ['RewardsHub.module.css', cssSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${name} must contain zero em-dashes or en-dashes`
      );
      assert.equal(
        /\d\/10\b/.test(src),
        false,
        `${name} must contain zero /10 rating strings`
      );
    }
  });

  it('validates metadata parity and @graph JSON-LD across vi/en/cs and fallback states', async () => {
    let failTranslations = false;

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
          setRequestLocale: () => {},
          getTranslations: async ({
            locale,
            namespace,
          }: {
            locale: string;
            namespace: string;
          }) => {
            if (failTranslations) {
              throw new Error('simulated translation outage');
            }
            const safeLocale: Locale =
              locale === 'en' || locale === 'cs' ? locale : 'vi';
            return createTranslator({
              locale: safeLocale,
              messages: MESSAGES_BY_LOCALE[safeLocale],
              namespace: namespace as never,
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
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement('main', null, children),
        };
      }
      if (req === '@/components/providers/ClientMessages') {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement(React.Fragment, null, children),
        };
      }
      if (req === '@/components/rewards/RewardsHubClient') {
        return {
          __esModule: true,
          default: () => React.createElement('div', { 'data-testid': 'hub' }),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      if (req === '@/server/rate/rewards-hub') {
        return {
          getRewardsHubSummary: async () => ({
            ok: true,
            liveSchema: false,
            authenticated: false,
            account: null,
            epoch: {
              epochNumber: 49,
              poolRate: 50000,
              status: 'open',
              startsAt: null,
              endsAt: null,
              fixedCap: true,
            },
            quests: [],
            ledger: [],
            rankPerks: [],
            spendUtilities: [],
          }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const rewardsMod = await import('../rewards/page');

      assert.equal(
        rewardsMod.revalidate,
        60,
        'rewards/page.tsx runtime revalidate must remain 60'
      );

      for (const locale of LOCALES) {
        const rewardsMsgs = MESSAGES_BY_LOCALE[locale].rewards as Record<
          string,
          string
        >;
        const navHome = (
          MESSAGES_BY_LOCALE[locale].rate as { nav: { home: string } }
        ).nav.home;
        const expectedTitle = fitTitle(
          [rewardsMsgs.metaTitle!, rewardsMsgs.title!],
          MAX_TITLE_LENGTH,
          locale
        );
        const expectedDescription = fitDescription(
          rewardsMsgs.metaDescription!,
          locale
        );

        const meta = await rewardsMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });

        assert.equal(meta.title, expectedTitle);
        assert.ok(
          typeof meta.title === 'string' &&
            meta.title.length > 0 &&
            meta.title.length <= MAX_TITLE_LENGTH,
          `[${locale}] title must fit <= ${MAX_TITLE_LENGTH} chars`
        );
        assert.equal(meta.description, expectedDescription);
        assert.ok(
          typeof meta.description === 'string' &&
            meta.description.length > 0 &&
            meta.description.length <= MAX_DESCRIPTION_LENGTH,
          `[${locale}] description must fit <= ${MAX_DESCRIPTION_LENGTH} chars`
        );
        assert.equal(meta.alternates?.canonical, `${SITE_URL}/rewards`);
        assert.equal(meta.alternates?.languages, undefined);
        assert.equal('languages' in (meta.alternates ?? {}), false);
        assert.deepEqual(meta.robots, buildRobotsMetadata());

        const og = meta.openGraph as Record<string, unknown> | undefined;
        const tw = meta.twitter as Record<string, unknown> | undefined;
        assert.ok(og, `[${locale}] openGraph must be defined`);
        assert.ok(tw, `[${locale}] twitter must be defined`);
        assert.equal(og.type, 'website');
        assert.equal(og.siteName, 'Rate.vn');
        assert.equal(og.locale, OG_LOCALE_BY_LANG[locale]);
        assert.equal(og.url, `${SITE_URL}/rewards`);
        assert.equal(og.title, expectedTitle);
        assert.equal(og.description, expectedDescription);
        assert.deepEqual(og.images, [SHARE_IMAGE]);

        assert.equal(tw.card, 'summary_large_image');
        assert.equal(tw.site, '@rate_vn');
        assert.equal(tw.title, og.title);
        assert.equal(tw.description, og.description);
        assert.deepEqual(tw.images, og.images);

        const serializedMeta = JSON.stringify(meta);
        assert.equal(
          /[\u2013\u2014]/.test(serializedMeta),
          false,
          `[${locale}] metadata must not contain em-dashes or en-dashes`
        );
        assert.equal(
          serializedMeta.includes('/10'),
          false,
          `[${locale}] metadata must not contain /10`
        );

        const html = renderToStaticMarkup(
          await rewardsMod.default({
            params: Promise.resolve({ locale }),
          })
        );
        const scripts = extractJsonLdScripts(html);
        assert.equal(
          scripts.length,
          1,
          `[${locale}] /rewards must emit a single @graph JSON-LD script`
        );
        const graph = assertCleanGraph(scripts[0]!, `/rewards (${locale})`);
        assert.equal(graph.length, 2);

        const breadcrumb = graph[0]!;
        assert.equal(breadcrumb['@type'], 'BreadcrumbList');
        assert.deepEqual(breadcrumb.itemListElement, [
          {
            '@type': 'ListItem',
            position: 1,
            name: navHome,
            item: SITE_URL,
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: rewardsMsgs.title,
            item: `${SITE_URL}/rewards`,
          },
        ]);

        const webPage = graph[1]!;
        assert.equal(webPage['@type'], 'WebPage');
        assert.equal(webPage['@id'], `${SITE_URL}/rewards#webpage`);
        assert.equal(webPage.url, `${SITE_URL}/rewards`);
        assert.equal(webPage.name, expectedTitle);
        assert.equal(webPage.description, expectedDescription);
        assert.equal(webPage.inLanguage, locale);
        assert.deepEqual(webPage.isPartOf, {
          '@id': `${SITE_URL}/#website`,
        });
        assert.deepEqual(webPage.publisher, {
          '@id': `${SITE_URL}/#organization`,
        });
      }

      // Unknown locale normalizes cleanly to vi without locale-prefixed URLs
      const unknownMeta = await rewardsMod.generateMetadata({
        params: Promise.resolve({ locale: 'fr' }),
      });
      assert.equal(unknownMeta.alternates?.canonical, `${SITE_URL}/rewards`);
      assert.equal(unknownMeta.alternates?.languages, undefined);
      assert.equal('languages' in (unknownMeta.alternates ?? {}), false);
      assert.equal(
        (unknownMeta.openGraph as Record<string, unknown> | undefined)?.locale,
        'vi_VN'
      );

      // Fail-open JSON-LD when translation lookup rejects during SSR
      failTranslations = true;
      const fallbackHtml = renderToStaticMarkup(
        await rewardsMod.default({
          params: Promise.resolve({ locale: 'en' }),
        })
      );
      const fallbackScripts = extractJsonLdScripts(fallbackHtml);
      assert.equal(fallbackScripts.length, 1);
      const fallbackGraph = assertCleanGraph(
        fallbackScripts[0]!,
        '/rewards fallback (en)'
      );
      assert.equal(fallbackGraph.length, 2);
      assert.equal(fallbackGraph[0]!['@type'], 'BreadcrumbList');
      assert.deepEqual(fallbackGraph[0]!.itemListElement, [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Home',
          item: SITE_URL,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Quests & RATE',
          item: `${SITE_URL}/rewards`,
        },
      ]);
      assert.equal(fallbackGraph[1]!['@type'], 'WebPage');
      assert.equal(fallbackGraph[1]!['@id'], `${SITE_URL}/rewards#webpage`);
      assert.equal(fallbackGraph[1]!.name, 'Quests & RATE');
      assert.equal(fallbackGraph[1]!.description, '');
      assert.equal(fallbackGraph[1]!.inLanguage, 'en');
    } finally {
      mod._load = origLoad;
    }
  });

  it('scopes CSS containment strictly to @media screen without touching sticky/above-fold ancestors', () => {
    const cssSrc = readFileSync(rewardsCssPath, 'utf8');
    const uncommentedCss = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');

    const screenBlocks = extractBalancedMediaBlocks(
      uncommentedCss,
      /@media\s+screen\s*\{/g
    );
    assert.ok(
      screenBlocks.length >= 1,
      'RewardsHub.module.css must contain at least one @media screen block'
    );

    let outsideScreenCss = uncommentedCss;
    for (const block of screenBlocks) {
      outsideScreenCss = outsideScreenCss.replace(block, '');
    }
    assert.doesNotMatch(
      outsideScreenCss,
      /\b(?:contain|content-visibility|contain-intrinsic-block-size|overflow-clip-margin)\s*:/,
      'Containment rules must live strictly inside @media screen (zero @media print leakage)'
    );

    const screenCss = screenBlocks.join('\n');
    assert.match(
      screenCss,
      /\.card\s*\{[^}]*contain:\s*layout\s+style;/,
      '@media screen must apply contain: layout style; on .card'
    );
    assert.match(
      screenCss,
      /\.mainStack\s*>\s*\.card:nth-child\(n\s*\+\s*2\)\s*,\s*\.sidebar\s*>\s*\.card:nth-child\(n\s*\+\s*2\)\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-block-size:\s*320px;[^}]*contain-intrinsic-block-size:\s*auto\s+320px;/s,
      '@media screen must apply content-visibility: auto and 320px intrinsic block-size fallback + auto on below-fold .mainStack and .sidebar cards'
    );

    // Sticky sidebar wrapper and layout/above-fold containers must never receive containment directly.
    assert.doesNotMatch(
      screenCss,
      /(?:^|[}\s])(?:\.sidebar|\.layoutGrid|\.rewardsHub|\.hudGrid|\.headerRow)\s*\{[^}]*(?:contain|content-visibility)\s*:/m,
      'Sticky .sidebar wrapper and layout/HUD containers must never receive contain or content-visibility'
    );

    // Verify .sidebar keeps position: sticky outside @media screen.
    assert.match(
      outsideScreenCss,
      /\.sidebar\s*\{[^}]*position:\s*sticky;/,
      '.sidebar must preserve position: sticky'
    );
  });
});
