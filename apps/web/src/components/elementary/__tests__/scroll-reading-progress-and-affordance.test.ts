import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as sass from 'sass';

import ScrollReadingProgress from '../ScrollReadingProgress';
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableRow,
} from '../../ui/table';
import { NavTabLink, NavTabs, TabsList, TabsTrigger } from '../../ui/tabs';

const here = dirname(fileURLToPath(import.meta.url));
const elementaryDir = join(here, '..');
const webSrcDir = join(here, '../../..');

const progressTsxPath = join(elementaryDir, 'ScrollReadingProgress.tsx');
const progressCssPath = join(elementaryDir, 'ScrollReadingProgress.module.css');
const navProgressCssPath = join(elementaryDir, 'NavigationProgress.module.css');
const scrollAffordanceCssPath = join(
  elementaryDir,
  'scroll-affordance.module.css'
);
const productScssPartialPath = join(webSrcDir, 'app/style/scss/_product.scss');

const detailRouteRelPaths = [
  'app/[locale]/smartphones/[slug]/page.tsx',
  'app/[locale]/compare/[versus]/page.tsx',
  'app/[locale]/businesses/[slug]/page.tsx',
  'app/[locale]/merchants/[id]/page.tsx',
  'app/[locale]/reviewers/[slug]/page.tsx',
  'app/[locale]/developers/page.tsx',
  'app/[locale]/about-us/page.tsx',
  'app/[locale]/faq/page.tsx',
  'app/[locale]/privacy-policy/page.tsx',
  'app/[locale]/terms/page.tsx',
] as const;

const horizontalAffordanceConsumerRelPaths = [
  'components/ui/tabs.tsx',
  'components/ui/table.tsx',
  'components/compare/CompareStickyHeader.tsx',
  'components/leaderboard/ProductOffersExplorer.tsx',
  'components/price-history/PriceHistorySection.tsx',
  'components/merchants/MerchantDirectoryExplorer.tsx',
  'app/[locale]/merchants/page.tsx',
  'components/developers/ApiPlaygroundClient.tsx',
  'components/watchlist/WatchlistComboOptimizer.tsx',
] as const;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('Wave A3 pure-CSS scroll reading progress & horizontal scrollability fade hints (DOS/Rate#4148)', () => {
  it('renders ScrollReadingProgress as a 0-JS Server Component with aria-hidden="true"', () => {
    const rawTsx = readFileSync(progressTsxPath, 'utf8');
    const codeOnly = stripComments(rawTsx);

    assert.doesNotMatch(
      codeOnly,
      /['"]use client['"]/,
      'ScrollReadingProgress.tsx must remain a Server Component without a use client directive'
    );
    assert.doesNotMatch(
      codeOnly,
      /\b(?:useEffect|useLayoutEffect|useState|useRef|addEventListener|onScroll)\b/,
      'ScrollReadingProgress.tsx must not ship client hooks or scroll listeners'
    );

    const html = renderToStaticMarkup(
      React.createElement(ScrollReadingProgress)
    );
    assert.match(html, /^<div\b[^>]*><\/div>$/);
    assert.match(html, /\baria-hidden="true"/);
    assert.match(html, /\bdata-slot="scroll-reading-progress"/);
    assert.match(html, /\bdata-testid="scroll-reading-progress"/);
    assert.match(html, /\bclass="bar"/);
  });

  it('gates ScrollReadingProgress.module.css on @supports(animation-timeline: scroll()) and prefers-reduced-motion: no-preference with compositor-only scaleX and non-colliding z-index', () => {
    const rawCss = readFileSync(progressCssPath, 'utf8');
    const navCss = readFileSync(navProgressCssPath, 'utf8');
    const compiled = sass.compileString(rawCss, { style: 'compressed' }).css;
    const bytes = Buffer.byteLength(compiled, 'utf8');

    assert.ok(
      bytes > 150 && bytes <= 1_000,
      `compiled ScrollReadingProgress.module.css (${bytes} B) must stay within (150..1000 B)`
    );

    assert.match(rawCss, /@layer\s+components\s*\{/);
    assert.match(
      rawCss,
      /@supports\s*\(\s*animation-timeline:\s*scroll\(\)\s*\)/
    );
    assert.match(
      rawCss,
      /@media\s+screen\s+and\s*\(\s*prefers-reduced-motion:\s*no-preference\s*\)/
    );
    assert.match(rawCss, /pointer-events:\s*none\s*;/);
    assert.match(rawCss, /height:\s*2\.5px\s*;/);
    assert.match(rawCss, /background:\s*var\(--rate-brand\)\s*;/);
    assert.match(rawCss, /right:\s*var\(--rate-assistant-width,\s*0px\)\s*;/);
    assert.match(rawCss, /transform-origin:\s*0\s+50%\s*;/);
    assert.match(rawCss, /transform:\s*scaleX\(0\)\s*;/);
    assert.match(
      rawCss,
      /animation-name:\s*scrollReadingGrow\s*;[\s\S]*?animation-duration:\s*1ms\s*;[\s\S]*?animation-timing-function:\s*linear\s*;[\s\S]*?animation-fill-mode:\s*both\s*;[\s\S]*?animation-timeline:\s*scroll\(root\)\s*;/,
      'explicit animation longhands with 1ms duration must precede animation-timeline: scroll(root)'
    );
    assert.match(rawCss, /@media\s+print\s*\{[\s\S]*?display:\s*none\s*;/);

    const keyframeMatch = rawCss.match(
      /@keyframes\s+scrollReadingGrow\s*\{([\s\S]*?\})\s*\}/
    );
    assert.ok(keyframeMatch, 'must declare @keyframes scrollReadingGrow');
    const keyframeBody = keyframeMatch[1] ?? '';
    assert.match(keyframeBody, /transform:\s*scaleX\(0\)/);
    assert.match(keyframeBody, /transform:\s*scaleX\(1\)/);
    assert.doesNotMatch(
      keyframeBody,
      /\b(?:width|height|left|right|top|bottom|margin|padding)\s*:/,
      '@keyframes scrollReadingGrow must animate compositor-only transform'
    );

    const readingZMatch = rawCss.match(/z-index:\s*(\d+)\s*;/);
    const navZMatch = navCss.match(/z-index:\s*(\d+)\s*;/);
    assert.ok(
      readingZMatch && navZMatch,
      'both progress bars must declare numeric z-index'
    );
    const readingZ = Number(readingZMatch[1]);
    const navZ = Number(navZMatch[1]);
    assert.ok(
      readingZ > 1030 && readingZ < navZ,
      `ScrollReadingProgress z-index (${readingZ}) must sit above sticky header (1030) and strictly below NavigationProgress (${navZ})`
    );

    assert.equal(
      /#[0-9a-f]{3,8}/i.test(stripComments(rawCss)),
      false,
      'ScrollReadingProgress.module.css must contain zero hardcoded hex colors'
    );
    assert.doesNotMatch(
      stripComments(rawCss),
      /:global\(/,
      'ScrollReadingProgress.module.css must stay pure local CSS Module'
    );
  });

  it('enforces pure-CSS scroll(self inline) horizontal fade masks and focus-ring protection in scroll-affordance.module.css', () => {
    const rawCss = readFileSync(scrollAffordanceCssPath, 'utf8');
    const compiled = sass.compileString(rawCss, { style: 'compressed' }).css;
    const bytes = Buffer.byteLength(compiled, 'utf8');

    assert.ok(
      bytes > 300 && bytes <= 1_500,
      `compiled scroll-affordance.module.css (${bytes} B) must stay within (300..1500 B)`
    );

    for (const propName of ['--rate-scroll-fade-l', '--rate-scroll-fade-r']) {
      const propRe = new RegExp(
        `@property\\s+${propName}\\s*\\{[\\s\\S]*?syntax:\\s*['"]<length>['"]\\s*;[\\s\\S]*?inherits:\\s*false\\s*;[\\s\\S]*?initial-value:\\s*0px\\s*;[\\s\\S]*?\\}`
      );
      assert.match(
        rawCss,
        propRe,
        `scroll-affordance.module.css must register ${propName} with initial-value: 0px so non-overflowing rails keep 0px fade`
      );
    }

    assert.match(rawCss, /@layer\s+components\s*\{/);
    assert.match(rawCss, /overscroll-behavior-x:\s*contain\s*;/);
    assert.match(rawCss, /-webkit-overflow-scrolling:\s*touch\s*;/);
    assert.match(rawCss, /scroll-padding-inline:\s*28px\s*;/);
    assert.match(
      rawCss,
      /\.scrollFadeRail\s*\{[\s\S]*?padding-block:\s*4px\s*;[\s\S]*?padding-inline:\s*6px\s*;/
    );
    assert.match(
      rawCss,
      /@supports\s*\(\s*animation-timeline:\s*scroll\(\)\s*\)/
    );
    assert.match(rawCss, /mask-image:\s*linear-gradient\(/);
    assert.match(
      rawCss,
      /animation-name:\s*scrollFadeInline\s*;[\s\S]*?animation-duration:\s*1ms\s*;[\s\S]*?animation-timing-function:\s*linear\s*;[\s\S]*?animation-fill-mode:\s*both\s*;[\s\S]*?animation-timeline:\s*scroll\(self\s+inline\)\s*;/,
      'explicit animation longhands with 1ms duration must precede animation-timeline: scroll(self inline)'
    );
    assert.match(
      rawCss,
      /\.scrollFadeX:focus-visible,\s*\.scrollFadeX:has\(:focus-visible\)\s*\{[\s\S]*?mask-image:\s*none\s*;/,
      'scroll containers and descendant controls must clear mask-image on :focus-visible so focus outlines never clip'
    );
    assert.match(rawCss, /@media\s+print\s*\{[\s\S]*?mask-image:\s*none\s*;/);
    assert.match(
      rawCss,
      /@keyframes\s+scrollFadeInline\s*\{[\s\S]*?0%\s*\{[\s\S]*?--rate-scroll-fade-l:\s*0px\s*;[\s\S]*?--rate-scroll-fade-r:\s*24px\s*;[\s\S]*?100%\s*\{[\s\S]*?--rate-scroll-fade-l:\s*24px\s*;[\s\S]*?--rate-scroll-fade-r:\s*0px\s*;/
    );

    const productScss = readFileSync(productScssPartialPath, 'utf8');
    assert.doesNotMatch(
      stripComments(productScss),
      /\.rate-pdv-jumpnav\b/,
      '_product.scss must not emit an unlayered .rate-pdv-jumpnav static mask-image overriding @layer components .scrollFadeX'
    );

    assert.equal(
      /#[0-9a-f]{3,8}/i.test(stripComments(rawCss)),
      false,
      'scroll-affordance.module.css must contain zero hardcoded hex colors'
    );
    assert.doesNotMatch(
      stripComments(rawCss),
      /:global\(/,
      'scroll-affordance.module.css must stay pure local CSS Module'
    );
  });

  it('applies scrollFadeX to NavTabs, TabsList, and horizontal TableContainer while omitting it on stacked TableContainer', () => {
    const navTabsHtml = renderToStaticMarkup(
      React.createElement(
        NavTabs,
        { 'aria-label': 'Product sections' },
        React.createElement(NavTabLink, { href: '#specs' }, 'Specs')
      )
    );
    assert.match(navTabsHtml, /\bdata-slot="nav-tabs"/);
    assert.match(navTabsHtml, /\bscrollFadeX\b/);

    const tabsListHtml = renderToStaticMarkup(
      React.createElement(
        TabsList,
        { 'aria-label': 'Filter tabs' },
        React.createElement(TabsTrigger, { active: true }, 'All')
      )
    );
    assert.match(tabsListHtml, /\bdata-slot="tabs-list"/);
    assert.match(tabsListHtml, /\bscrollFadeX\b/);

    const horizontalTableHtml = renderToStaticMarkup(
      React.createElement(
        TableContainer,
        { 'aria-label': 'Comparison matrix' },
        React.createElement(
          Table,
          null,
          React.createElement(
            TableBody,
            null,
            React.createElement(
              TableRow,
              null,
              React.createElement(TableCell, null, 'Value')
            )
          )
        )
      )
    );
    assert.match(horizontalTableHtml, /\bscrollFadeX\b/);

    const stackedTableHtml = renderToStaticMarkup(
      React.createElement(
        TableContainer,
        { stacked: true, 'aria-label': 'Stacked table' },
        React.createElement(
          Table,
          null,
          React.createElement(
            TableBody,
            null,
            React.createElement(
              TableRow,
              null,
              React.createElement(TableCell, null, 'Value')
            )
          )
        )
      )
    );
    assert.doesNotMatch(stackedTableHtml, /\bscrollFadeX\b/);
    assert.match(stackedTableHtml, /\bstacked\b/);
  });

  it('wires ScrollReadingProgress across long detail/editorial routes and scroll-affordance across horizontal rails with zero em/en-dashes', () => {
    for (const rel of detailRouteRelPaths) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.ok(
        src.includes(
          "import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';"
        ),
        `${rel} must import ScrollReadingProgress`
      );
      assert.ok(
        src.includes('<ScrollReadingProgress />'),
        `${rel} must mount <ScrollReadingProgress />`
      );
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }

    for (const rel of horizontalAffordanceConsumerRelPaths) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.ok(
        src.includes(
          "from '@/components/elementary/scroll-affordance.module.css'"
        ),
        `${rel} must import scroll-affordance.module.css`
      );
      assert.ok(
        src.includes('scrollStyles.scrollFadeX'),
        `${rel} must apply scrollStyles.scrollFadeX`
      );
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }

    // Keep MerchantDirectory SSR facade and client explorer horizontal rail classes aligned.
    const merchantFacadeSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/merchants/page.tsx'),
      'utf8'
    );
    const merchantClientSrc = readFileSync(
      join(webSrcDir, 'components/merchants/MerchantDirectoryExplorer.tsx'),
      'utf8'
    );
    assert.ok(
      merchantFacadeSrc.includes('scrollStyles.scrollFadeRail') &&
        merchantClientSrc.includes('scrollStyles.scrollFadeRail'),
      'merchants SSR facade and MerchantDirectoryExplorer must both apply scrollFadeRail for hydration parity'
    );

    for (const absPath of [
      progressTsxPath,
      progressCssPath,
      scrollAffordanceCssPath,
      productScssPartialPath,
      fileURLToPath(import.meta.url),
    ]) {
      const src = readFileSync(absPath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${absPath} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
