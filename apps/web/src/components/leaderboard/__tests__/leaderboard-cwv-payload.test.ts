import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import type { LeaderboardHubCategoryPreview } from '@/lib/leaderboard-hub';
import { pickClientMessages } from '@/lib/client-messages';
import viMessages from '../../../../locales/vi.json';
import enMessages from '../../../../locales/en.json';
import csMessages from '../../../../locales/cs.json';
import {
  LeaderboardIcon,
  getLeaderboardCategoryIconName,
  type LeaderboardIconName,
} from '../LeaderboardIcon';
import {
  buildLeaderboardCsvContent,
  buildLeaderboardJsonPayload,
  buildLeaderboardMarkdownDocument,
  type LeaderboardExportEntry,
} from '../leaderboard-export';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const MESSAGES_BY_LOCALE = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
} as const;

function readWebSrc(relPath: string): string {
  return readFileSync(join(webSrcDir, relPath), 'utf8');
}

function stripTypeOnlyImports(source: string): string {
  return source
    .replace(/^\s*import\s+type\s+[\s\S]*?from\s+['"][^'"]+['"]\s*;?/gm, '')
    .replace(/^\s*export\s+type\s+[\s\S]*?from\s+['"][^'"]+['"]\s*;?/gm, '');
}

async function runTests() {
  console.warn('Testing /leaderboard CWV payload guards (DOS/Rate#3868)...');

  const pageSrc = readWebSrc('app/[locale]/leaderboard/page.tsx');
  const lazyHubShellSrc = readWebSrc(
    'components/leaderboard/LazyLeaderboardHubShell.tsx'
  );
  const facadeSrc = readWebSrc(
    'components/leaderboard/LeaderboardHubSsrFacade.tsx'
  );
  const hubShellSrc = readWebSrc(
    'components/leaderboard/LeaderboardHubShell.tsx'
  );
  const explorerSrc = readWebSrc(
    'components/leaderboard/LeaderboardExplorer.tsx'
  );
  const pickerSrc = readWebSrc(
    'components/leaderboard/CategoryPickerPopover.tsx'
  );
  const iconSrc = readWebSrc('components/leaderboard/LeaderboardIcon.tsx');
  const exportSrc = readWebSrc('components/leaderboard/leaderboard-export.ts');
  const explorerCssSrc = readWebSrc(
    'components/leaderboard/LeaderboardExplorer.module.css'
  );

  // 1. Source hygiene: zero em-dashes or en-dashes across all leaderboard perf files.
  for (const [name, src] of [
    ['leaderboard/page.tsx', pageSrc],
    ['LazyLeaderboardHubShell.tsx', lazyHubShellSrc],
    ['LeaderboardHubSsrFacade.tsx', facadeSrc],
    ['LeaderboardHubShell.tsx', hubShellSrc],
    ['LeaderboardExplorer.tsx', explorerSrc],
    ['CategoryPickerPopover.tsx', pickerSrc],
    ['LeaderboardIcon.tsx', iconSrc],
    ['leaderboard-export.ts', exportSrc],
    ['LeaderboardExplorer.module.css', explorerCssSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      `${name} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 2. Eliminate eager <Link> prefetch storm across /leaderboard route files.
  for (const [name, src] of [
    ['leaderboard/page.tsx', pageSrc],
    ['LazyLeaderboardHubShell.tsx', lazyHubShellSrc],
    ['LeaderboardHubSsrFacade.tsx', facadeSrc],
    ['LeaderboardHubShell.tsx', hubShellSrc],
    ['LeaderboardExplorer.tsx', explorerSrc],
    ['CategoryPickerPopover.tsx', pickerSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      /\bfrom\s+['"]@\/lib\/navigation['"]/,
      `${name} must not import eager Link from @/lib/navigation`
    );
    assert.doesNotMatch(
      src,
      /<Link[\s>]/,
      `${name} must use <IntentLink> instead of eager <Link>`
    );
  }
  assert.match(
    facadeSrc,
    /<IntentLink[\s>]/,
    'LeaderboardHubSsrFacade.tsx must render <IntentLink> for Hub links'
  );
  assert.match(
    hubShellSrc,
    /<IntentLink[\s>]/,
    'LeaderboardHubShell.tsx must render <IntentLink> for Hub links'
  );
  assert.match(
    explorerSrc,
    /<IntentLink[\s>]/,
    'LeaderboardExplorer.tsx must render <IntentLink> for Detail links'
  );

  // 3. Zero react-icons imports anywhere in /leaderboard page or client components.
  const ANY_REACT_ICONS_RE =
    /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s*\(\s*['"]react-icons(?:\/[^'"]+)?['"]\s*\)/;
  for (const [name, src] of [
    ['leaderboard/page.tsx', pageSrc],
    ['LazyLeaderboardHubShell.tsx', lazyHubShellSrc],
    ['LeaderboardHubSsrFacade.tsx', facadeSrc],
    ['LeaderboardHubShell.tsx', hubShellSrc],
    ['LeaderboardExplorer.tsx', explorerSrc],
    ['CategoryPickerPopover.tsx', pickerSrc],
    ['LeaderboardIcon.tsx', iconSrc],
    ['leaderboard-export.ts', exportSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      ANY_REACT_ICONS_RE,
      `${name} must not import react-icons (DOS/Rate#3868)`
    );
  }

  // 4. Initial /leaderboard page renders LazyLeaderboardHubShell with LeaderboardHubSsrFacade and lean Hub-only RSC props (DOS/Rate#3868, #3918, #4054).
  assert.match(
    pageSrc,
    /import\s+LazyLeaderboardHubShell\s+from\s+['"]@\/components\/leaderboard\/LazyLeaderboardHubShell['"]/,
    'leaderboard/page.tsx must import LazyLeaderboardHubShell'
  );
  assert.match(
    pageSrc,
    /import\s+LeaderboardHubSsrFacade\s+from\s+['"]@\/components\/leaderboard\/LeaderboardHubSsrFacade['"]/,
    'leaderboard/page.tsx must import LeaderboardHubSsrFacade'
  );
  assert.doesNotMatch(
    pageSrc,
    /import\s+LeaderboardHubShell\s+from\s+['"]@\/components\/leaderboard\/LeaderboardHubShell['"]/,
    'leaderboard/page.tsx must not eagerly import LeaderboardHubShell (DOS/Rate#4054)'
  );
  assert.doesNotMatch(
    pageSrc,
    /import\s+LeaderboardExplorer\s+from\s+['"]@\/components\/leaderboard\/LeaderboardExplorer['"]/,
    'leaderboard/page.tsx must not eagerly import LeaderboardExplorer'
  );
  assert.doesNotMatch(
    pageSrc,
    /\bgetCrossPlatformDealRadar\b/,
    'leaderboard/page.tsx must not eagerly fetch or serialize dealRadar on default Hub SSR (DOS/Rate#3918)'
  );
  assert.doesNotMatch(
    pageSrc,
    /\bbuildLeaderboardCategoryPayload\b/,
    'leaderboard/page.tsx must not build eager first-tab catalog rows on default Hub SSR (DOS/Rate#3918)'
  );
  const shellJsxMatch = pageSrc.match(
    /<LazyLeaderboardHubShell[\s\S]*?<LeaderboardHubSsrFacade[\s\S]*?\/>[\s\S]*?\/>/
  );
  assert.ok(
    shellJsxMatch,
    'leaderboard/page.tsx must render <LazyLeaderboardHubShell ssrFallback={<LeaderboardHubSsrFacade ... />} />'
  );
  const shellJsx = shellJsxMatch[0];
  assert.doesNotMatch(
    shellJsx,
    /\bproducts\s*=/,
    'LazyLeaderboardHubShell must not receive eager products rows from leaderboard/page.tsx (DOS/Rate#3918)'
  );
  assert.doesNotMatch(
    shellJsx,
    /\bdealRadar\s*=/,
    'LazyLeaderboardHubShell must not receive eager dealRadar from leaderboard/page.tsx (DOS/Rate#3918)'
  );
  assert.doesNotMatch(
    shellJsx,
    /\bfilteredReviewCounts\s*=/,
    'LazyLeaderboardHubShell must not receive eager filteredReviewCounts from leaderboard/page.tsx (DOS/Rate#3918)'
  );
  assert.match(
    shellJsx,
    /\bhubPreviews=\{hubPreviews\}/,
    'LazyLeaderboardHubShell must receive compact hubPreviews'
  );
  assert.match(
    shellJsx,
    /\bcategoryCounts=\{categoryCounts\}/,
    'LazyLeaderboardHubShell must receive categoryCounts'
  );
  assert.match(
    shellJsx,
    /\bssrFallback=\{/,
    'LazyLeaderboardHubShell must pass ssrFallback={<LeaderboardHubSsrFacade ... />}'
  );

  // 4b. CSS content-visibility containment scoped to below-the-fold .hubCardDeferred (idx >= 4) inside @media screen (DOS/Rate#3918, #4081).
  const uncommentedExplorerCss = explorerCssSrc.replace(
    /\/\*[\s\S]*?\*\//g,
    ''
  );
  const screenMediaBlocks: string[] = [];
  for (const match of uncommentedExplorerCss.matchAll(
    /@media\s+screen\s*\{/g
  )) {
    const start = match.index ?? 0;
    const openBrace = uncommentedExplorerCss.indexOf('{', start);
    if (openBrace === -1) continue;
    let depth = 0;
    for (let i = openBrace; i < uncommentedExplorerCss.length; i += 1) {
      if (uncommentedExplorerCss[i] === '{') depth += 1;
      else if (uncommentedExplorerCss[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          screenMediaBlocks.push(uncommentedExplorerCss.slice(start, i + 1));
          break;
        }
      }
    }
  }
  assert.ok(
    screenMediaBlocks.length >= 1,
    'LeaderboardExplorer.module.css must declare a @media screen containment block'
  );
  const screenMediaBlock = screenMediaBlocks.join('\n');
  let nonScreenExplorerCss = uncommentedExplorerCss;
  for (const block of screenMediaBlocks) {
    nonScreenExplorerCss = nonScreenExplorerCss.replace(block, '');
  }
  const hubCardDeferredMatch = screenMediaBlock.match(
    /\.hubCardDeferred\s*\{[\s\S]*?\}/
  );
  assert.ok(
    hubCardDeferredMatch,
    'LeaderboardExplorer.module.css must define .hubCardDeferred inside @media screen for below-the-fold hub cards'
  );
  const hubCardDeferredBlock = hubCardDeferredMatch[0];
  assert.match(
    hubCardDeferredBlock,
    /content-visibility\s*:\s*auto\s*;/,
    '.hubCardDeferred must use content-visibility: auto to skip off-screen layout/paint'
  );
  assert.match(
    hubCardDeferredBlock,
    /contain-intrinsic-size\s*:\s*0\s+\d+px\s*;/,
    '.hubCardDeferred must define contain-intrinsic-size with 0 inline width and calibrated block height'
  );
  assert.match(
    hubCardDeferredBlock,
    /contain-intrinsic-block-size\s*:\s*auto\s+\d+px\s*;/,
    '.hubCardDeferred must define contain-intrinsic-block-size: auto <height> to remember rendered height'
  );
  assert.match(
    screenMediaBlock,
    /\.hubCard\s*\{\s*contain\s*:\s*layout\s+style\s*;\s*\}/,
    '@media screen must isolate above-the-fold .hubCard via contain: layout style'
  );
  assert.doesNotMatch(
    nonScreenExplorerCss,
    /\.hubCard(?:Deferred)?\b[^}]*(?:contain:|content-visibility:)/,
    'Hub card containment and content-visibility must remain scoped strictly to @media screen (preserving @media print)'
  );
  for (const [name, src] of [
    ['LeaderboardHubSsrFacade.tsx', facadeSrc],
    ['LeaderboardHubShell.tsx', hubShellSrc],
    ['LeaderboardExplorer.tsx', explorerSrc],
  ] as const) {
    assert.match(
      src,
      /styles\.hubCardDeferred/,
      `${name} must apply styles.hubCardDeferred to below-the-fold hub cards (idx >= 4)`
    );
    assert.match(
      src,
      /<span\b[^>]*className=\{styles\.hubThumbLink\}[^>]*aria-hidden="true"/,
      `${name} must wrap hub thumbnails in <span className={styles.hubThumbLink} aria-hidden="true"> instead of a duplicate <IntentLink> (DOS/Rate#4081)`
    );
    assert.doesNotMatch(
      src,
      /<IntentLink\b[^>]*className=\{styles\.hubThumbLink\}/,
      `${name} must not render duplicate hidden <IntentLink> wrappers around hub thumbnails (DOS/Rate#4081)`
    );
  }

  // 4c. Hub hydration guards: memoized HubCategoryCard, deferred search, and lazy-mounted CategoryPickerPopover body.
  assert.match(
    hubShellSrc,
    /\bmemo\s*\(\s*function\s+HubCategoryCard\b/,
    'LeaderboardHubShell.tsx must memoize HubCategoryCard'
  );
  assert.match(
    hubShellSrc,
    /\buseDeferredValue\s*\(\s*hubQuery\s*\)/,
    'LeaderboardHubShell.tsx must defer hubQuery filtering via useDeferredValue'
  );
  assert.match(
    pickerSrc,
    /if\s*\(\s*!isOpen\s*\)\s*return\s*\[\s*\]\s*;/,
    'CategoryPickerPopover.tsx must skip grouping all categories while closed'
  );

  // 5. LazyLeaderboardHubShell.tsx, LeaderboardHubSsrFacade.tsx, LeaderboardHubShell.tsx, and CategoryPickerPopover.tsx keep zero heavy runtime deps.
  const lazyHubRuntime = stripTypeOnlyImports(lazyHubShellSrc);
  const facadeRuntime = stripTypeOnlyImports(facadeSrc);
  const hubRuntime = stripTypeOnlyImports(hubShellSrc);
  const pickerRuntime = stripTypeOnlyImports(pickerSrc);
  for (const [name, runtimeSrc] of [
    ['LazyLeaderboardHubShell.tsx', lazyHubRuntime],
    ['LeaderboardHubSsrFacade.tsx', facadeRuntime],
    ['LeaderboardHubShell.tsx', hubRuntime],
    ['CategoryPickerPopover.tsx', pickerRuntime],
  ] as const) {
    for (const forbidden of [
      '@/lib/rate-domain',
      '@/lib/rate-domain-core',
      '@/lib/deal-radar',
      '@repo/shared-data/rules',
      '@/lib/leaderboard-engine',
      '@/lib/use-case-weights',
      '@/components/compare/UseCaseWeightBar',
      '@/components/ui/select',
      '@/lib/csv-safe',
      '@/lib/item-directory',
    ]) {
      const re = new RegExp(
        `\\bfrom\\s+['"]${forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`
      );
      assert.doesNotMatch(
        runtimeSrc,
        re,
        `${name} must not eagerly import ${forbidden} at runtime`
      );
    }
  }
  assert.match(
    hubShellSrc,
    /import\s*\(\s*['"]\.\/LeaderboardExplorer['"]\s*\)/,
    'LeaderboardHubShell.tsx must lazy-load LeaderboardExplorer via dynamic import'
  );
  assert.match(
    hubShellSrc,
    /\blazy\s*\(/,
    'LeaderboardHubShell.tsx must wrap LeaderboardExplorer in React.lazy'
  );

  // 6. LeaderboardExplorer.tsx decouples rate-domain, deal-radar, and export builders.
  const explorerRuntime = stripTypeOnlyImports(explorerSrc);
  for (const forbidden of [
    '@/lib/rate-domain',
    '@/lib/deal-radar',
    '@/lib/csv-safe',
  ]) {
    const re = new RegExp(
      `\\bfrom\\s+['"]${forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`
    );
    assert.doesNotMatch(
      explorerRuntime,
      re,
      `LeaderboardExplorer.tsx must not import ${forbidden} (use rate-domain-shell / deal-radar-client / leaderboard-export)`
    );
  }
  assert.match(
    explorerSrc,
    /from\s+['"]@\/lib\/rate-domain-shell['"]/,
    'LeaderboardExplorer.tsx must import from @/lib/rate-domain-shell'
  );
  assert.match(
    explorerSrc,
    /from\s+['"]@\/lib\/deal-radar-client['"]/,
    'LeaderboardExplorer.tsx must import from @/lib/deal-radar-client'
  );
  assert.match(
    explorerSrc,
    /await\s+import\s*\(\s*['"]\.\/leaderboard-export['"]\s*\)/,
    'LeaderboardExplorer.tsx must dynamically import ./leaderboard-export on export click'
  );

  // 7. Runtime verification: LeaderboardIcon renders all 38 categories + 12 inline + shared sprites.
  for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
    const iconName = getLeaderboardCategoryIconName(slug);
    const html = renderToStaticMarkup(
      React.createElement(LeaderboardIcon, {
        name: iconName,
        'aria-hidden': true,
      })
    );
    assert.match(
      html,
      /<svg\b[^>]*aria-hidden="true"/,
      `LeaderboardIcon(${slug} -> ${iconName}) must render accessible svg`
    );
  }
  for (const inlineIcon of [
    'awardFill',
    'batteryCharging',
    'cameraFill',
    'earbuds',
    'fire',
    'folder2Open',
    'funnel',
    'gem',
    'lightningCharge',
    'tablet',
    'trophyFill',
    'x',
    'chevronDown',
    'grid',
    'shieldCheck',
    'arrowLeftRight',
    'search',
    'star',
    'bell',
    'plusLg',
  ] as const satisfies readonly LeaderboardIconName[]) {
    const html = renderToStaticMarkup(
      React.createElement(LeaderboardIcon, {
        name: inlineIcon,
        'aria-hidden': true,
      })
    );
    assert.match(
      html,
      /<svg\b[^>]*aria-hidden="true"/,
      `LeaderboardIcon(${inlineIcon}) must render svg with aria-hidden`
    );
    if (
      inlineIcon === 'star' ||
      inlineIcon === 'bell' ||
      inlineIcon === 'plusLg'
    ) {
      assert.match(
        html,
        /\/img\/icons\.svg/,
        `LeaderboardIcon(${inlineIcon}) must route SpriteIconName to /img/icons.svg`
      );
    }
  }

  // 8. Runtime verification: leaderboard-export builds safe CSV/Markdown/JSON with 5-star scores.
  const sampleExportEntry: LeaderboardExportEntry = {
    product: {
      id: 'prod-1',
      slug: 'iphone-16-pro-max-256gb',
      name: '=cmd|test',
      brand: 'Apple',
      model: 'iPhone 16 Pro Max',
      model_key: 'apple-iphone-16-pro-max-256gb',
      entity_type: 'product',
      min_price: 29_990_000,
      max_price: 33_990_000,
      merchant_count: 5,
      total_reviews: 40,
      authentic_review_count: 38,
      average_rating: 4.8,
      user_rating_weighted: 4.8,
      expert_rating: 9.2,
      has_5g: true,
      images: [],
      colors: [],
      specifications: {},
      key_specs: {},
      status: 'published',
      metadata: {},
    },
    categorySlug: 'smartphones',
    userScore5: 4.8,
    expertScore10: 9.2,
    activeScore5: 4.7,
    criteria: {
      screen: 4.8,
      performance: 4.9,
      camera: 4.7,
      battery: 4.6,
      value: 4.2,
    },
    categoryCriteria: {
      display: 4.8,
      performance: 4.9,
      camera: 4.7,
      battery: 4.6,
      value: 4.2,
    },
  };

  const csv = buildLeaderboardCsvContent({
    entries: [sampleExportEntry],
    activeCategory: 'smartphones',
    activeCategoryCriteria: [],
    scoreDigits: 1,
    radarIndex: new Map(),
  });
  assert.ok(
    csv.includes("'=cmd|test"),
    'CSV export must neutralize spreadsheet formula injection via escapeCsvCell'
  );
  assert.ok(
    csv.includes(',4.6,'),
    'CSV export must convert 9.2/10 expert score to 4.6/5 stars'
  );
  assert.doesNotMatch(csv, /\/10/, 'CSV export must never display /10');

  const md = buildLeaderboardMarkdownDocument({
    entries: [sampleExportEntry],
    activeCategory: 'smartphones',
    activeScoreLabel: 'Combined',
    scoreDigits: 1,
    unratedShort: '-',
    radarIndex: new Map(),
    locale: 'en',
  });
  assert.match(md, /### 🏆 Rate\.vn Leaderboard \(SMARTPHONES - Combined\)/);
  assert.match(md, /4\.6/);
  assert.doesNotMatch(md, /\/10/, 'Markdown export must never display /10');

  const json = buildLeaderboardJsonPayload({
    entries: [sampleExportEntry],
    activeCategory: 'smartphones',
    activeCriterion: 'combined',
    weightMode: 'default',
    radarIndex: new Map(),
  });
  assert.equal(json.count, 1);
  assert.equal(json.items[0]?.slug, 'iphone-16-pro-max-256gb');

  // 9. Runtime SSR verification: LeaderboardHubShell renders Hub grid with User-before-Expert 5-star badges.
  const req = createRequire(import.meta.url);
  const Module = req('node:module') as {
    _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = Module._load;
  const origCssExt = Module._extensions?.['.css'];
  if (Module._extensions && !Module._extensions['.css']) {
    Module._extensions['.css'] = (mod) => {
      mod.exports = new Proxy(
        {},
        { get: (_target, prop) => (typeof prop === 'string' ? prop : '') }
      );
    };
  }
  Module._load = function patchedLoad(
    request: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (request === 'next/navigation') {
      return {
        useSearchParams: () => new URLSearchParams(),
      };
    }
    if (request === '@/lib/navigation') {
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
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const [
      { default: LeaderboardHubShell },
      { default: LeaderboardHubSsrFacade },
    ] = await Promise.all([
      import('../LeaderboardHubShell'),
      import('../LeaderboardHubSsrFacade'),
    ]);
    const samplePreview: LeaderboardHubCategoryPreview = {
      slug: 'smartphones' as CanonicalCategorySlug,
      totalCount: 12,
      viewCount: 1500,
      activityScore: 100,
      items: [
        {
          id: 'p1',
          slug: 'iphone-16-pro-max-256gb',
          itemSlug: 'iphone-16-pro-max',
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          productHref: '/smartphones/iphone-16-pro-max-256gb',
          thumbnail: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
          userScore5: 4.8,
          authenticCount: 38,
          expertScore10: 9.2,
          priceText: '29.990.000 ₫',
        },
        {
          id: 'p2',
          slug: 'galaxy-s25-ultra-512gb',
          itemSlug: 'galaxy-s25-ultra',
          variantKey: '512gb',
          variantCount: 2,
          name: 'Galaxy S25 Ultra 512GB',
          brand: 'Samsung',
          productHref: '/smartphones/galaxy-s25-ultra-512gb',
          thumbnail: '/img/devices/samsung-galaxy-s25-ultra-512gb.jpg',
          userScore5: 4.7,
          authenticCount: 25,
          expertScore10: 9.0,
          priceText: '28.490.000 ₫',
        },
        {
          id: 'p3',
          slug: 'google-pixel-9-pro-256gb',
          name: 'Google Pixel 9 Pro 256GB',
          productHref: '/smartphones/google-pixel-9-pro-256gb',
          userScore5: 4.6,
          authenticCount: 14,
        },
      ],
    };

    const sixCategoryPreviews: LeaderboardHubCategoryPreview[] = [
      samplePreview,
      ...(
        [
          'laptops',
          'tablets',
          'smartwatches',
          'earbuds',
          'tvs',
        ] as readonly CanonicalCategorySlug[]
      ).map((catSlug, idx) => ({
        slug: catSlug,
        totalCount: 10 - idx,
        viewCount: 1000 - idx * 100,
        activityScore: 80 - idx * 5,
        items: [
          {
            id: `${catSlug}-1`,
            slug: `${catSlug}-top-1`,
            name: `${catSlug} Top 1`,
            productHref: `/${catSlug}/${catSlug}-top-1`,
            userScore5: 4.7,
            authenticCount: 12,
          },
          {
            id: `${catSlug}-2`,
            slug: `${catSlug}-top-2`,
            name: `${catSlug} Top 2`,
            productHref: `/${catSlug}/${catSlug}-top-2`,
            userScore5: 4.5,
            authenticCount: 8,
          },
        ],
      })),
    ];

    const IntlProvider = NextIntlClientProvider as React.ComponentType<{
      locale: string;
      messages: Record<string, unknown>;
      timeZone?: string;
      children?: React.ReactNode;
    }>;

    const normalizeDynamicAttrs = (html: string) =>
      html
        .replace(/\sdata-leaderboard-hub-facade="true"/g, '')
        .replace(/aria-controls="[^"]*"/g, 'aria-controls="POPOVER_ID"')
        .replace(/id="[^"]*"/g, 'id="POPOVER_ID"');

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const messages = pickClientMessages(
        MESSAGES_BY_LOCALE[locale],
        'leaderboard'
      );
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages,
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(LeaderboardHubShell, {
            categoryCounts: {
              smartphones: 12,
              laptops: 10,
              tablets: 9,
              smartwatches: 8,
              earbuds: 7,
              tvs: 6,
            },
            hubPreviews: sixCategoryPreviews,
            initialView: 'hub',
            locale,
          })
        )
      );
      const facadeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages,
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(LeaderboardHubSsrFacade, {
            categoryCounts: {
              smartphones: 12,
              laptops: 10,
              tablets: 9,
              smartwatches: 8,
              earbuds: 7,
              tvs: 6,
            },
            hubPreviews: sixCategoryPreviews,
            initialView: 'hub',
            locale,
          })
        )
      );
      assert.equal(
        normalizeDynamicAttrs(facadeHtml),
        normalizeDynamicAttrs(html),
        `${locale}: LeaderboardHubSsrFacade and LeaderboardHubShell must emit identical SSR HTML with slimmed hubPreviews`
      );
      assert.match(html, /data-testid="leaderboard-hub-view"/);
      assert.match(html, /data-testid="hub-card-smartphones"/);
      const totalRows = 3 + 5 * 2;
      assert.equal(
        html.match(/data-testid="hub-item-row"/g)?.length,
        totalRows,
        `${locale}: Hub SSR must render one hub-item-row per preview item without products prop`
      );
      // Exactly 1 <a> per hub row (item name link only) + 1 header Compare CTA = totalRows + 1 anchors total (halved from 2*totalRows + 1).
      assert.equal(
        facadeHtml.match(/<a\b/g)?.length,
        totalRows + 1,
        `${locale}: Hub SSR must emit only 1 anchor per hub row plus 1 compare CTA (zero duplicate hidden thumbnail anchors)`
      );
      assert.doesNotMatch(
        facadeHtml,
        /<a\b[^>]*tabindex="-1"/i,
        `${locale}: Hub SSR must emit zero hidden tabindex=-1 thumbnail anchors`
      );
      assert.equal(
        facadeHtml.match(
          /<span\b[^>]*class="hubThumbLink"[^>]*aria-hidden="true"/g
        )?.length,
        totalRows,
        `${locale}: Every hub row thumbnail must render as <span class="hubThumbLink" aria-hidden="true">`
      );
      // Above-the-fold cards (idx 0..3) omit hubCardDeferred; below-the-fold cards (idx >= 4) apply hubCardDeferred.
      for (const aboveSlug of [
        'smartphones',
        'laptops',
        'tablets',
        'smartwatches',
      ]) {
        assert.match(
          facadeHtml,
          new RegExp(
            `<article class="hubCard" data-testid="hub-card-${aboveSlug}"`
          ),
          `${locale}: Above-the-fold card ${aboveSlug} must not have hubCardDeferred`
        );
      }
      for (const belowSlug of ['earbuds', 'tvs']) {
        assert.match(
          facadeHtml,
          new RegExp(
            `<article class="hubCard hubCardDeferred" data-testid="hub-card-${belowSlug}"`
          ),
          `${locale}: Below-the-fold card ${belowSlug} must apply hubCardDeferred`
        );
      }
      // Compare-pin CTA preserves default bare slug + non-default @variantKey pin on slimmed payload.
      assert.match(
        facadeHtml,
        /href="\/compare\?cat=smartphones&amp;slugs=iphone-16-pro-max,galaxy-s25-ultra@512gb,google-pixel-9-pro-256gb/,
        `${locale}: Compare CTA must preserve identical variant-pinning with omitted defaultVariantId/variantCount`
      );
      assert.match(html, /href="\/smartphones\/iphone-16-pro-max-256gb"/);
      // Closed CategoryPickerPopover keeps aria-controls target container while omitting heavy hidden children.
      assert.match(
        html,
        /data-testid="category-picker-popover"/,
        `${locale}: closed CategoryPickerPopover must keep popover container for aria-controls`
      );
      assert.doesNotMatch(
        html,
        /data-testid="category-picker-grid"/,
        `${locale}: closed CategoryPickerPopover must not eagerly render 38-category grid on initial SSR`
      );
      assert.doesNotMatch(
        html,
        /data-testid="category-picker-search"/,
        `${locale}: closed CategoryPickerPopover must not eagerly render hidden search input on initial SSR`
      );
      assert.doesNotMatch(
        html,
        /\/10\b|thang 10/i,
        `${locale}: Hub SSR must follow 5-star rule (no /10 or thang 10)`
      );
      const itemStart = html.indexOf('iPhone 16 Pro Max 256GB');
      const itemEnd = html.indexOf('Galaxy S25 Ultra 512GB');
      assert.ok(
        itemStart > 0 && itemEnd > itemStart,
        `${locale}: Hub SSR must render ranked items in order`
      );
      const itemSlice = html.slice(itemStart, itemEnd);
      const userToken = locale === 'en' ? '4.8' : '4,8';
      const expertToken = locale === 'en' ? '4.6' : '4,6';
      const userStarIdx = itemSlice.indexOf(userToken);
      const expertStarIdx = itemSlice.indexOf(expertToken);
      assert.ok(
        userStarIdx > 0 && expertStarIdx > 0 && userStarIdx < expertStarIdx,
        `${locale}: Hub SSR must render User rating (${userToken}) before Expert rating (${expertToken})`
      );
    }

    // 10. Deep-link ?cat= / ?category= support in both Hub shell and Explorer.
    assert.match(
      hubShellSrc,
      /searchParams\.get\('cat'\)\s*\?\?\s*searchParams\.get\('category'\)/,
      'LeaderboardHubShell.tsx must support both ?cat= and ?category= deep-links'
    );
    assert.match(
      explorerSrc,
      /effectiveParams\.get\('cat'\)\s*\?\?\s*effectiveParams\.get\('category'\)/,
      'LeaderboardExplorer.tsx must support both ?cat= and ?category= deep-links'
    );
    assert.match(
      explorerSrc,
      /hasExplicitWeightQuery/,
      'LeaderboardExplorer.tsx TabFromUrl must preserve ?preset= / ?persona= / ?weights= deep-links without bouncing back to Hub'
    );
    // All 3 URL-normalizing effects (criterion, brand, preset/weights) must wait
    // until isActiveCategoryLoaded is true so on-demand fetches never wipe deep-links (#3918).
    const loadedGuards = explorerSrc.match(
      /if\s*\(\s*viewMode\s*!==\s*'category'\s*\|\|\s*!isActiveCategoryLoaded\s*\)\s*return\s*;/g
    );
    assert.equal(
      loadedGuards?.length,
      3,
      'LeaderboardExplorer.tsx must guard criterion, brand, and preset/weights URL effects on isActiveCategoryLoaded (DOS/Rate#3918)'
    );

    // 11. LeaderboardHubSsrFacade passes primitive fallbackCategory/fallbackSize to ProductImage instead of serializing <ImagePlaceholder /> JSX across RSC boundary (DOS/Rate#4125).
    assert.match(
      facadeSrc,
      /<ProductImage[\s\S]*?\bfallbackCategory=\{preview\.slug\}[\s\S]*?\bfallbackSize="fill"[\s\S]*?\/>/,
      'LeaderboardHubSsrFacade.tsx must pass primitive fallbackCategory={preview.slug} and fallbackSize="fill" to ProductImage (DOS/Rate#4125)'
    );
    assert.doesNotMatch(
      facadeSrc,
      /<ProductImage[\s\S]*?\bfallback=\{[\s\S]*?\/>/,
      'LeaderboardHubSsrFacade.tsx must not serialize JSX fallback={<ImagePlaceholder ... />} into ProductImage client boundary (DOS/Rate#4125)'
    );
  } finally {
    Module._load = origLoad;
    if (Module._extensions && !origCssExt) {
      delete Module._extensions['.css'];
    }
  }

  console.warn('  ✅ /leaderboard CWV payload guards passed (DOS/Rate#3868)');
}

void runTests();
