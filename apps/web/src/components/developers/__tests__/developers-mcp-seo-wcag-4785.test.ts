import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import {
  pickClientMessages,
  pickClientMessagesDelta,
} from '../../../lib/client-messages';
import {
  SITE_URL,
  buildMerchantDetailJsonLd,
  developersWebApiJsonLd,
} from '../../../lib/seo';
import {
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
} from '../../../server/rate/mcp';
import ClientMessagesDeltaProvider from '../../providers/ClientMessagesDeltaProvider';
import ApiPlaygroundClient, {
  clearPlaygroundTimer,
  formatPlaygroundResponseAnnouncement,
  schedulePlaygroundAnnouncement,
} from '../ApiPlaygroundClient';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const CATALOGS = {
  en: enMessages as unknown as Record<string, unknown>,
  vi: viMessages as unknown as Record<string, unknown>,
} as const;

describe('/developers & /mcp SEO, Speakable, WCAG 2.2 AA, and live region (DOS/Rate#4785)', () => {
  it('adds SpeakableSpecification with hostile-selector fallback to developersWebApiJsonLd and buildMerchantDetailJsonLd', () => {
    const devDoc = developersWebApiJsonLd({
      locale: 'vi',
      name: 'Rate API & Rate MCP Server',
      description: 'Public Open-Core REST API and MCP documentation.',
      homeLabel: 'Trang chủ',
      developersLabel: 'API',
    });
    const devWebPage = devDoc['@graph'][1] as Record<string, unknown>;
    assert.deepEqual(devWebPage.speakable, {
      '@type': 'SpeakableSpecification',
      cssSelector: ['h1', '[data-testid="developers-hero-subtitle"]'],
    });

    const devHostile = developersWebApiJsonLd({
      locale: 'en',
      name: 'Rate API',
      description: 'Docs',
      homeLabel: 'Home',
      developersLabel: 'API',
      speakableSelectors: ['<script>alert(1)</script>', 'body > *'],
    });
    assert.deepEqual(
      (devHostile['@graph'][1] as Record<string, unknown>).speakable,
      {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1'],
      }
    );

    const merchantDoc = buildMerchantDetailJsonLd({
      id: 'cellphones-official',
      locale: 'en',
      name: 'CellphoneS Official',
      homeLabel: 'Home',
      merchantsLabel: 'Merchants',
    });
    const merchantProfilePage = merchantDoc['@graph'][1] as Record<
      string,
      unknown
    >;
    assert.deepEqual(merchantProfilePage.speakable, {
      '@type': 'SpeakableSpecification',
      cssSelector: [
        'h1',
        '[data-testid="merchant-review-summary"]',
        '[data-testid="merchant-trust-label"]',
      ],
    });

    const merchantHostile = buildMerchantDetailJsonLd({
      id: 'cellphones-official',
      locale: 'vi',
      name: 'CellphoneS',
      homeLabel: 'Trang chủ',
      merchantsLabel: 'Cửa hàng',
      speakableSelectors: ['div:has(> script)', ''],
    });
    assert.deepEqual(
      (merchantHostile['@graph'][1] as Record<string, unknown>).speakable,
      {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1'],
      }
    );
  });

  it('hardens /developers with visible breadcrumb, endpoints TableCaption, Speakable hero target, and 44px mobile CTAs', () => {
    const src = readFileSync(
      join(webSrcDir, 'app/[locale]/developers/page.tsx'),
      'utf8'
    );

    // Visible <nav> breadcrumb matching BreadcrumbList JSON-LD
    const navMatch = src.match(
      /<nav[\s\S]*?data-testid="breadcrumb"[\s\S]*?<\/nav>/
    );
    assert.ok(
      navMatch,
      'developers/page.tsx must render visible <nav data-testid="breadcrumb">'
    );
    const nav = navMatch[0];
    assert.match(nav, /aria-label=\{policyCopy\.breadcrumbAriaLabel\}/);
    assert.match(nav, /<ol\b/);
    assert.match(nav, /<IntentLink[\s\S]*?href="\/"/);
    assert.match(
      nav,
      /className="inline-flex min-h-\[44px\] items-center[^"]*sm:min-h-\[24px\] lg:min-h-0"/
    );
    assert.match(nav, /\{tNav\('home'\)\}/);
    assert.match(nav, /aria-current="page"/);
    assert.match(nav, /\{tNav\('developers'\)\}/);

    // Hero Speakable target
    assert.match(src, /data-testid="developers-hero-subtitle"/);

    // Endpoints TableCaption sr-only
    assert.match(
      src,
      /<TableCaption\s+className="sr-only">\s*\{t\('endpointsTitle'\)\}\s*<\/TableCaption>/
    );

    // All 4 Hero and 3 MCP Quickstart size="sm" CTAs have min-h-[44px] and sm:min-h-9
    const smButtons = [...src.matchAll(/<Button[\s\S]*?\bsize="sm"[\s\S]*?>/g)];
    assert.equal(
      smButtons.length,
      7,
      'developers/page.tsx should have 7 size="sm" CTA buttons'
    );
    for (const match of smButtons) {
      assert.match(
        match[0],
        /\bmin-h-\[44px\](?=[\s"])/,
        'every size="sm" CTA on /developers must enforce min-h-[44px] on mobile'
      );
      assert.match(
        match[0],
        /\bsm:min-h-9\b/,
        'every size="sm" CTA on /developers must set sm:min-h-9 on desktop'
      );
    }

    // #versioning-policy exposes plain AI discovery links alongside server-card.json
    const versioningMatch = src.match(
      /<section\s+id="versioning-policy"[\s\S]*?<\/section>/
    );
    assert.ok(
      versioningMatch,
      'developers/page.tsx must render <section id="versioning-policy">'
    );
    const versioningSection = versioningMatch[0];
    for (const [href, labelProp] of [
      ['/.well-known/mcp/server-card.json', 'mcpServerCardLabel'],
      ['/.well-known/ai-plugin.json', 'aiPluginLabel'],
      ['/.well-known/agent-card.json', 'agentCardLabel'],
      ['/llms-full.txt', 'llmsFullLabel'],
    ] as const) {
      const escapedHref = href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const linkRegex = new RegExp(
        `<a\\b[^>]*href="${escapedHref}"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>\\s*\\{policyCopy\\.${labelProp}\\}\\s*<\\/a>`
      );
      assert.match(
        versioningSection,
        linkRegex,
        `#versioning-policy must render plain <a> link to ${href} with policyCopy.${labelProp}`
      );
      const labelMatches = src.match(new RegExp(`\\b${labelProp}:`, 'g')) ?? [];
      assert.equal(
        labelMatches.length,
        3,
        `developers/page.tsx must declare ${labelProp} in interface, vi, and en copy`
      );
    }

    // Strict typography & brand guards
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
    assert.doesNotMatch(src, /\bDOS Labs\b/i);
  });

  it('hardens /mcp with #organization JSON-LD linking, SpeakableSpecification, visible breadcrumb, and 44px mobile CTAs/Discovery links', () => {
    const src = readFileSync(
      join(webSrcDir, 'app/[locale]/mcp/page.tsx'),
      'utf8'
    );

    // JSON-LD graph linking to #organization and #website via typed refs and SpeakableSpecification
    assert.match(src, /isPartOf:\s*buildRateWebSiteRef\(\)/);
    assert.match(src, /publisher:\s*buildRateOrganizationRef\(\)/);
    assert.match(src, /provider:\s*buildRateOrganizationRef\(\)/);
    assert.equal(
      src.includes("'@type': 'Organization'"),
      false,
      'mcp/page.tsx must not embed duplicate inline Organization in WebAPI.provider'
    );
    assert.match(
      src,
      /buildSpeakableSpecification\(\[\s*'h1',\s*'\[data-testid="mcp-hero-subtitle"\]',?\s*\]\)/
    );
    assert.match(src, /data-testid="mcp-hero-subtitle"/);

    // Visible <nav> breadcrumb matching BreadcrumbList JSON-LD
    const navMatch = src.match(
      /<nav[\s\S]*?data-testid="breadcrumb"[\s\S]*?<\/nav>/
    );
    assert.ok(
      navMatch,
      'mcp/page.tsx must render visible <nav data-testid="breadcrumb">'
    );
    const nav = navMatch[0];
    assert.match(nav, /aria-label=\{copy\.breadcrumbAriaLabel\}/);
    assert.match(nav, /<ol\b/);
    assert.match(nav, /<IntentLink[\s\S]*?href="\/"/);
    assert.match(
      nav,
      /className="inline-flex min-h-\[44px\] items-center[^"]*sm:min-h-\[24px\] lg:min-h-0"/
    );
    assert.match(nav, /\{tNav\('home'\)\}/);
    assert.match(nav, /aria-current="page"/);
    assert.match(nav, /\{copy\.breadcrumbMcp\}/);

    // All 6 Hero + Quickstart size="sm" CTAs have min-h-[44px] and sm:min-h-9
    const smButtons = [...src.matchAll(/<Button[\s\S]*?\bsize="sm"[\s\S]*?>/g)];
    assert.equal(
      smButtons.length,
      6,
      'mcp/page.tsx should have 6 size="sm" CTA buttons'
    );
    for (const match of smButtons) {
      assert.match(match[0], /\bmin-h-\[44px\](?=[\s"])/);
      assert.match(match[0], /\bsm:min-h-9\b/);
    }

    // All 12 Discovery links have min-h-[44px] and sm:min-h-9
    const discoverySection = src.slice(src.indexOf('id="discovery"'));
    const discoveryLinks = [
      ...discoverySection.matchAll(/<(?:a|IntentLink)\b[\s\S]*?>/g),
    ];
    assert.equal(
      discoveryLinks.length,
      12,
      'mcp/page.tsx discovery section should have 12 links'
    );
    for (const match of discoveryLinks) {
      assert.match(match[0], /\bmin-h-\[44px\](?=[\s"])/);
      assert.match(match[0], /\bsm:min-h-9\b/);
    }

    // Strict typography & brand guards
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
    assert.doesNotMatch(src, /\bDOS Labs\b/i);
    assert.equal(SITE_URL, 'https://rate.vn', 'SITE_URL constant sanity check');
  });

  it('renders ApiPlaygroundClient with slimmed delta and persistent polite live region with clean timer lifecycle', async () => {
    const playgroundSrc = readFileSync(
      join(webSrcDir, 'components/developers/ApiPlaygroundClient.tsx'),
      'utf8'
    );

    // Renders cleanly on both en and vi using ONLY shared + developers delta (proves zero missing keys)
    for (const locale of ['en', 'vi'] as const) {
      const catalog = CATALOGS[locale];
      const shared = pickClientMessages(catalog, 'shared');
      const delta = pickClientMessagesDelta(catalog, 'developers');
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: shared, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: delta },
            React.createElement(ApiPlaygroundClient)
          )
        )
      );
      assert.ok(
        html.includes(
          'role="status" aria-live="polite" aria-atomic="true" class="sr-only" data-testid="api-playground-status"></div>'
        ),
        `${locale}: ApiPlaygroundClient must persistently render empty polite status live region`
      );
      assert.doesNotMatch(html, /[\u2013\u2014]|&[mn]dash;/i);
    }

    // Pure announcement formatting helper
    assert.equal(
      formatPlaygroundResponseAnnouncement({
        statusCode: null,
        latencyMs: 42,
        locale: 'en',
        responseTitle: 'JSON response',
      }),
      ''
    );
    assert.equal(
      formatPlaygroundResponseAnnouncement({
        statusCode: 200,
        latencyMs: 42,
        locale: 'en',
        responseTitle: 'JSON response',
      }),
      'JSON response: HTTP 200 (42 ms)'
    );
    assert.equal(
      formatPlaygroundResponseAnnouncement({
        statusCode: 400,
        latencyMs: null,
        locale: 'vi',
        responseTitle: 'JSON trả về',
      }),
      'JSON trả về: HTTP 400'
    );

    // Timer lifecycle: schedules, resets after delay, and respects mountedRef unmount guard
    const messages: string[] = [];
    const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
      current: null,
    };
    const mountedRef = { current: true };
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => messages.push(msg),
      'Copied JSON',
      15,
      mountedRef
    );
    assert.deepEqual(messages, ['Copied JSON']);
    assert.notEqual(timerRef.current, null);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(messages, ['Copied JSON', '']);
    assert.equal(timerRef.current, null);

    // Unmount guard prevents setState when unmounted
    mountedRef.current = false;
    schedulePlaygroundAnnouncement(
      timerRef,
      (msg) => messages.push(msg),
      'Ignored after unmount',
      15,
      mountedRef
    );
    assert.deepEqual(messages, ['Copied JSON', '']);
    assert.equal(timerRef.current, null);
    clearPlaygroundTimer(timerRef);

    // Verify all 4 copy actions, live response, and unmount cleanup are wired
    assert.match(
      playgroundSrc,
      /clearPlaygroundTimer\(liveAnnouncementTimerRef\)/
    );
    assert.match(playgroundSrc, /formatPlaygroundResponseAnnouncement\(/);
    const announcementCalls = [
      ...playgroundSrc.matchAll(
        /(?<!function\s)schedulePlaygroundAnnouncement\(/g
      ),
    ];
    assert.equal(
      announcementCalls.length,
      5,
      'ApiPlaygroundClient must call schedulePlaygroundAnnouncement for all 4 copy confirmations and live response'
    );
    assert.doesNotMatch(playgroundSrc, /[\u2013\u2014]|&[mn]dash;/i);
  });

  it('aligns outbound OpenAPI links on /developers to canonical api.rate.vn/v1/openapi.json while keeping same-origin paths (DOS/Rate#6475)', () => {
    const devSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/developers/page.tsx'),
      'utf8'
    );
    const playgroundSrc = readFileSync(
      join(webSrcDir, 'components/developers/ApiPlaygroundClient.tsx'),
      'utf8'
    );

    const seoDescFnMatch = devSrc.match(
      /function buildDevelopersSeoDescription\([\s\S]*?\n\}/
    );
    assert.ok(
      seoDescFnMatch,
      'developers/page.tsx must define buildDevelopersSeoDescription'
    );
    assert.ok(
      seoDescFnMatch[0].includes('https://api.rate.vn/v1/openapi.json'),
      'buildDevelopersSeoDescription must reference canonical https://api.rate.vn/v1/openapi.json'
    );
    assert.ok(
      !seoDescFnMatch[0].includes('/api/v1/rate/openapi.json'),
      'buildDevelopersSeoDescription must not use relative /api/v1/rate/openapi.json'
    );

    const devCanonicalHrefs = devSrc.match(
      /href="https:\/\/api\.rate\.vn\/v1\/openapi\.json"/g
    );
    assert.equal(
      devCanonicalHrefs?.length,
      2,
      'developers/page.tsx must have exactly 2 canonical outbound OpenAPI hrefs (hero CTA + endpoints section)'
    );
    assert.doesNotMatch(
      devSrc,
      /href="\/api\/v1\/rate\/openapi\.json"/,
      'developers/page.tsx must not have relative OpenAPI anchor hrefs'
    );
    assert.match(
      devSrc,
      /path:\s*'\/api\/v1\/rate\/openapi\.json',/,
      'developers/page.tsx endpoint table row path must stay relative same-origin'
    );

    const playgroundCanonicalHrefs = playgroundSrc.match(
      /href="https:\/\/api\.rate\.vn\/v1\/openapi\.json"/g
    );
    assert.equal(
      playgroundCanonicalHrefs?.length,
      1,
      'ApiPlaygroundClient.tsx must have 1 canonical outbound OpenAPI header badge href'
    );
    assert.doesNotMatch(
      playgroundSrc,
      /href="\/api\/v1\/rate\/openapi\.json"/,
      'ApiPlaygroundClient.tsx must not have relative OpenAPI anchor hrefs'
    );
    assert.match(
      playgroundSrc,
      /id:\s*'openapi-spec',[\s\S]*?path:\s*'\/api\/v1\/rate\/openapi\.json',/,
      'ApiPlaygroundClient.tsx interactive openapi-spec preset path must stay relative same-origin'
    );

    // Locale visible copy for developers.endpointsFullReference must match canonical href (DOS/Rate#6486)
    for (const locale of ['en', 'vi'] as const) {
      const devMessages = CATALOGS[locale].developers as Record<
        string,
        unknown
      >;
      const copy = String(devMessages.endpointsFullReference ?? '');
      assert.ok(
        copy.includes('https://api.rate.vn/v1/openapi.json'),
        `${locale}: developers.endpointsFullReference must include canonical https://api.rate.vn/v1/openapi.json`
      );
      assert.ok(
        !copy.includes('/api/v1/rate/openapi.json'),
        `${locale}: developers.endpointsFullReference must not include relative /api/v1/rate/openapi.json`
      );
    }
  });

  it('displays canonical api.rate.vn/v1/* labels for combo-cart and og while keeping same-origin playground fetches (DOS/Rate#6516)', () => {
    const devSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/developers/page.tsx'),
      'utf8'
    );
    const playgroundSrc = readFileSync(
      join(webSrcDir, 'components/developers/ApiPlaygroundClient.tsx'),
      'utf8'
    );

    assert.match(
      devSrc,
      /interface ApiEndpointSpec\s*\{[\s\S]*?readonly displayPath\?: string;/,
      'developers/page.tsx must declare optional displayPath on ApiEndpointSpec'
    );
    assert.match(
      devSrc,
      /const apiEndpointsSpec: ApiEndpointSpec\[\] = \[/,
      'developers/page.tsx must type apiEndpointsSpec as ApiEndpointSpec[]'
    );
    assert.match(
      devSrc,
      /path:\s*'\/api\/v1\/rate\/combo-cart',\s*displayPath:\s*'https:\/\/api\.rate\.vn\/v1\/combo-cart',/,
      'combo-cart spec entry must keep same-origin path and display canonical https://api.rate.vn/v1/combo-cart'
    );
    assert.match(
      devSrc,
      /path:\s*'\/api\/v1\/rate\/og',\s*displayPath:\s*'https:\/\/api\.rate\.vn\/v1\/og',/,
      'og spec entry must keep same-origin path and display canonical https://api.rate.vn/v1/og'
    );
    assert.match(
      devSrc,
      /data-label=\{t\('thPath'\)\}[\s\S]*?\{ep\.displayPath \?\? ep\.path\}/,
      'developers/page.tsx endpoint table must render ep.displayPath ?? ep.path'
    );

    // Keep interactive playground fetching same-origin paths without cross-origin drift
    assert.match(
      playgroundSrc,
      /id:\s*'combo-cart',[\s\S]*?path:\s*'\/api\/v1\/rate\/combo-cart\?/,
      'ApiPlaygroundClient.tsx combo-cart preset must stay same-origin /api/v1/rate/combo-cart?...'
    );
    assert.match(
      playgroundSrc,
      /id:\s*'origin-lookup',[\s\S]*?path:\s*'\/api\/v1\/rate\/origin-lookup\?/,
      'ApiPlaygroundClient.tsx origin-lookup preset must stay same-origin /api/v1/rate/origin-lookup?...'
    );
    assert.doesNotMatch(
      playgroundSrc,
      /path:\s*'https:\/\/api\.rate\.vn\/v1\/(?:combo-cart|og)/,
      'ApiPlaygroundClient.tsx must not switch playground fetch paths cross-origin'
    );
  });

  it('renders a dynamic 4-counter MCP surface summary strip (21/4/9/6) with localized labels on /mcp (DOS/Rate#6727)', () => {
    const src = readFileSync(
      join(webSrcDir, 'app/[locale]/mcp/page.tsx'),
      'utf8'
    );

    // Keep published MCP surface counts strictly unchanged
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    assert.equal(MCP_RESOURCE_DEFINITIONS.length, 4);
    assert.equal(MCP_RESOURCE_TEMPLATE_DEFINITIONS.length, 9);
    assert.equal(MCP_PROMPT_DEFINITIONS.length, 6);

    // All 4 definition arrays are imported and wired dynamically into surfaceSummaryItems
    for (const defName of [
      'MCP_TOOL_DEFINITIONS',
      'MCP_RESOURCE_DEFINITIONS',
      'MCP_RESOURCE_TEMPLATE_DEFINITIONS',
      'MCP_PROMPT_DEFINITIONS',
    ] as const) {
      assert.match(
        src,
        new RegExp(
          `import\\s*\\{[\\s\\S]*?\\b${defName}\\b[\\s\\S]*?\\}\\s*from\\s*'@/server/rate/mcp'`
        ),
        `mcp/page.tsx must import ${defName} from @/server/rate/mcp`
      );
      assert.match(
        src,
        new RegExp(`count:\\s*${defName}\\.length`),
        `mcp/page.tsx must derive summary count dynamically from ${defName}.length`
      );
    }

    // Localized labels declared in interface, vi, and en copy
    for (const labelKey of [
      'surfaceToolsLabel',
      'surfaceResourcesLabel',
      'surfaceResourceTemplatesLabel',
      'surfacePromptsLabel',
    ] as const) {
      const matches = src.match(new RegExp(`\\b${labelKey}:`, 'g')) ?? [];
      assert.equal(
        matches.length,
        3,
        `mcp/page.tsx must declare ${labelKey} in interface, vi, and en copy`
      );
    }

    // Responsive 2x2 mobile / 4-col sm+ semantic <dl> strip using design tokens
    const dlMatch = src.match(
      /<dl[\s\S]*?data-testid="mcp-surface-summary"[\s\S]*?<\/dl>/
    );
    assert.ok(
      dlMatch,
      'mcp/page.tsx must render <dl data-testid="mcp-surface-summary">'
    );
    const dl = dlMatch[0];
    assert.match(dl, /\bgrid-cols-2\b/);
    assert.match(dl, /\bsm:grid-cols-4\b/);
    assert.match(dl, /\bborder-border-subtle\b/);
    assert.match(dl, /\bbg-elevated\b/);
    assert.match(dl, /\btext-fg-secondary\b/);
    assert.match(dl, /\btext-fg-primary\b/);
    assert.match(dl, /\bmin-w-0\b/);
    assert.match(dl, /<dt\b/);
    assert.match(dl, /<dd\b/);
  });
});
