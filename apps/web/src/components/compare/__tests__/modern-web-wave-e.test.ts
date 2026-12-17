import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { countSidebarActiveFilters } from '../../../app/[locale]/components/list-sidebar-one';
import DealFinderWorkspace from '../../deals/DealFinderWorkspace';
import {
  createEmptyPendingDealsInteraction,
  observeDealsFacadeInteraction,
  replayPendingDealsInteraction,
} from '../../deals/LazyDealFinderWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

type Locale = 'vi' | 'en' | 'cs';

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const LOCALE_CATALOGS: Readonly<Record<Locale, Record<string, unknown>>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
};

describe('Modern Web Wave E - Wave D polish & leaderboard/directory ergonomics (DOS/Rate#4245)', () => {
  it('exposes price_desc sort option with vi/en/cs parity and conditional aria-controls on Deals filter trigger', () => {
    const viDeals = (
      viMessages as unknown as Record<string, Record<string, string>>
    ).deals;
    const enDeals = (
      enMessages as unknown as Record<string, Record<string, string>>
    ).deals;
    const csDeals = (
      csMessages as unknown as Record<string, Record<string, string>>
    ).deals;

    assert.ok(viDeals?.sortPriceDesc, 'vi.deals.sortPriceDesc must exist');
    assert.ok(enDeals?.sortPriceDesc, 'en.deals.sortPriceDesc must exist');
    assert.ok(csDeals?.sortPriceDesc, 'cs.deals.sortPriceDesc must exist');
    assert.notEqual(
      csDeals?.sortPriceDesc,
      enDeals?.sortPriceDesc,
      'cs.deals.sortPriceDesc must be localized Czech, not English'
    );
    for (const val of [
      viDeals?.sortPriceDesc ?? '',
      enDeals?.sortPriceDesc ?? '',
      csDeals?.sortPriceDesc ?? '',
    ]) {
      assert.doesNotMatch(val, /[—–]/, 'sortPriceDesc must have zero dashes');
      assert.doesNotMatch(
        val,
        /\/10\b/,
        'sortPriceDesc must follow 5-star-only rule'
      );
    }

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: pickClientMessages(LOCALE_CATALOGS[locale], 'deals'),
          },
          React.createElement(DealFinderWorkspace, {
            products: [],
            dealRadar: null,
          })
        )
      );

      assert.match(
        html,
        /<option value="price_desc">/,
        `${locale}: DealFinderWorkspace must render price_desc option`
      );
      assert.doesNotMatch(
        html,
        /data-testid="deals-filter-sheet-trigger"[^>]*aria-controls="dealsFilterSheet"/,
        `${locale}: closed Deals filter trigger must not point aria-controls to unmounted #dealsFilterSheet`
      );
      assert.doesNotMatch(
        html,
        /aria-controls="dealsFilterSheet"[^>]*data-testid="deals-filter-sheet-trigger"/,
        `${locale}: closed Deals filter trigger must omit aria-controls="dealsFilterSheet"`
      );
    }

    const workspaceSrc = readFileSync(
      join(webSrcDir, 'components/deals/DealFinderWorkspace.tsx'),
      'utf8'
    );
    const facadeSrc = readFileSync(
      join(webSrcDir, 'components/deals/DealFinderSsrFacade.tsx'),
      'utf8'
    );

    // Filter sheet sort select includes price_desc.
    assert.match(
      workspaceSrc,
      /data-testid="deals-sheet-sort"[\s\S]{0,600}<option value="price_desc">\{t\('sortPriceDesc'\)\}<\/option>/,
      'DealFinderWorkspace filter sheet sort select must include price_desc option'
    );
    assert.match(
      facadeSrc,
      /<option value="price_desc">\{t\('sortPriceDesc'\)\}<\/option>/,
      'DealFinderSsrFacade inline sort select must include price_desc option for SSR parity'
    );

    // Conditional aria-controls only while filterSheetOpen is true.
    assert.match(
      workspaceSrc,
      /aria-controls=\{filterSheetOpen \? 'dealsFilterSheet' : undefined\}/,
      'DealFinderWorkspace must set aria-controls="dealsFilterSheet" only while filterSheetOpen is true'
    );
    assert.doesNotMatch(
      facadeSrc,
      /aria-controls="dealsFilterSheet"/,
      'Closed DealFinderSsrFacade trigger must not emit aria-controls="dealsFilterSheet"'
    );

    // Preserve saved draftPersona on Apply (never overwrite with effectiveDraftPersona fallback).
    assert.match(
      workspaceSrc,
      /handleApplyFilterSheet[\s\S]{0,300}setPersona\(draftPersona\);/,
      'handleApplyFilterSheet must preserve saved draftPersona'
    );
    assert.doesNotMatch(
      workspaceSrc,
      /setPersona\(effectiveDraftPersona\)/,
      'handleApplyFilterSheet must not overwrite saved persona with effectiveDraftPersona fallback'
    );

    // Reconcile open sheet draft state when external URL state is accepted.
    assert.match(
      workspaceSrc,
      /applyUrlState\s*=\s*useCallback\(\(next:\s*DealsUrlState\)\s*=>\s*\{[\s\S]{0,600}setDraftCategory\(next\.cat\);[\s\S]{0,120}setDraftPersona\(next\.persona\);[\s\S]{0,120}setDraftCampaign\(next\.saleMode\);[\s\S]{0,120}setDraftMaxBudget\(next\.budget\);[\s\S]{0,120}setDraftSort\(next\.sort\);/,
      'applyUrlState must reconcile open filter sheet draft values with accepted external URL state'
    );
  });

  it('captures Space keydown on LazyDealFinderWorkspace SSR facade trigger and replays opening the filter sheet', async () => {
    const createMockFacade = () => {
      const pending = createEmptyPendingDealsInteraction();
      let mounted = false;
      const listeners = new Map<string, Array<(evt: unknown) => void>>();

      const facadeRoot = {
        nodeType: 1,
        tagName: 'DIV',
        getAttribute(attr: string) {
          return attr === 'data-deals-facade' ? 'true' : null;
        },
        closest(selector: string) {
          return selector === '[data-deals-facade="true"]' ? facadeRoot : null;
        },
      };

      const triggerButton = {
        nodeType: 1,
        tagName: 'BUTTON',
        getAttribute(attr: string) {
          if (attr === 'data-testid') return 'deals-filter-sheet-trigger';
          return null;
        },
        closest(selector: string) {
          if (selector === '[data-deals-facade="true"]') return facadeRoot;
          if (selector === '[data-testid="deals-filter-sheet-trigger"]') {
            return triggerButton;
          }
          if (selector.includes('button')) return triggerButton;
          return null;
        },
      };

      const container = {
        addEventListener(type: string, fn: (evt: unknown) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        removeEventListener(type: string, fn: (evt: unknown) => void) {
          const list = listeners.get(type) ?? [];
          listeners.set(
            type,
            list.filter((entry) => entry !== fn)
          );
        },
        querySelector(selector: string) {
          if (selector === '[data-deals-facade="true"]') return facadeRoot;
          return null;
        },
      };

      const cleanup = observeDealsFacadeInteraction(
        container as unknown as HTMLElement,
        {
          pending,
          onPreload: () => {},
          onMount: () => {
            mounted = true;
          },
        }
      );

      return {
        pending,
        listeners,
        triggerButton,
        getMounted: () => mounted,
        cleanup,
      };
    };

    // 1. Plain Space keydown on trigger prevents scroll, captures openFilterSheet intent, mounts, and replays.
    const spaceHarness = createMockFacade();
    let prevented = 0;
    for (const handler of spaceHarness.listeners.get('keydown') ?? []) {
      handler({
        key: ' ',
        code: 'Space',
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        repeat: false,
        target: spaceHarness.triggerButton,
        preventDefault() {
          prevented += 1;
        },
      });
    }
    spaceHarness.cleanup();

    assert.equal(prevented, 1);
    assert.equal(spaceHarness.getMounted(), true);
    assert.equal(spaceHarness.pending.openFilterSheet, true);
    assert.equal(spaceHarness.pending.focusKind, 'filter-sheet');

    let replayedClicks = 0;
    const liveContainer = {
      isConnected: true,
      querySelector(selector: string) {
        if (selector === '[data-testid="deals-filter-sheet-trigger"]') {
          return {
            click() {
              replayedClicks += 1;
            },
          };
        }
        return null;
      },
    };
    const cancelReplay = replayPendingDealsInteraction(
      liveContainer as unknown as HTMLElement,
      spaceHarness.pending
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    cancelReplay();
    assert.equal(replayedClicks, 1);
    assert.equal(spaceHarness.pending.openFilterSheet, false);

    // 2. Modified or repeated Space keydown must NOT mark openFilterSheet.
    for (const badEvent of [
      { key: ' ', code: 'Space', ctrlKey: true },
      { key: ' ', code: 'Space', altKey: true },
      { key: ' ', code: 'Space', metaKey: true },
      { key: ' ', code: 'Space', shiftKey: true },
      { key: ' ', code: 'Space', repeat: true },
      { key: 'Tab', code: 'Tab' },
    ]) {
      const harness = createMockFacade();
      let p = 0;
      for (const handler of harness.listeners.get('keydown') ?? []) {
        handler({
          ...badEvent,
          target: harness.triggerButton,
          preventDefault() {
            p += 1;
          },
        });
      }
      harness.cleanup();
      assert.equal(
        harness.pending.openFilterSheet,
        false,
        `Event ${JSON.stringify(badEvent)} must not trigger openFilterSheet`
      );
      assert.equal(p, 0);
    }
  });

  it('uses parseActiveRelationFilters and catalog-specific guards in countSidebarActiveFilters', () => {
    // Unknown relation keys and invalid relation values are excluded.
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams(
          'rel_chip=snapdragon-8-elite&rel_unknown=foo&rel_developed_by=../etc/passwd,-leading-dash,bad%20val!'
        ),
        'real-estate-projects'
      ),
      0
    );

    // Valid relation slugs & UUIDs are counted and deduplicated.
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams(
          'rel_developed_by=vinhomes,vinhomes,11111111-1111-4111-8111-111111111111&rel_built_by=coteccons'
        ),
        'real-estate-projects'
      ),
      3
    );

    // province & district counted ONLY in place catalogs; district ignored without province; invalid district rejected.
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('province=ha-noi&district=ba-dinh'),
        'restaurants'
      ),
      2
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('province=ha-noi&district=quan-999'),
        'restaurants'
      ),
      1
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('district=ba-dinh'),
        'restaurants'
      ),
      0
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('province=ha-noi&district=ba-dinh'),
        'smartphones'
      ),
      0
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('province=ha-noi&district=ba-dinh'),
        'banks'
      ),
      0
    );

    // sector counted ONLY in chains catalog.
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('sector=restaurants'),
        'chains'
      ),
      1
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('sector=restaurants'),
        'smartphones'
      ),
      0
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('sector=restaurants'),
        'restaurants'
      ),
      0
    );

    // type counted ONLY in banks / hosting-providers / telecom-providers with matching sanitizer.
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('type=joint_stock'),
        'banks'
      ),
      1
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('type=joint_stock'),
        'hosting-providers'
      ),
      0
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('type=joint_stock'),
        'smartphones'
      ),
      0
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('type=unknown_bank_type'),
        'banks'
      ),
      0
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('type=vn_hosting_vps'),
        'hosting-providers'
      ),
      1
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('type=full_service_carrier'),
        'telecom-providers'
      ),
      1
    );
    assert.equal(
      countSidebarActiveFilters(
        new URLSearchParams('type=full_service_carrier'),
        'banks'
      ),
      0
    );

    // ListSidebarOne passes safeCategorySlug into countSidebarActiveFilters.
    const sidebarSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/components/list-sidebar-one.tsx'),
      'utf8'
    );
    assert.match(
      sidebarSrc,
      /countSidebarActiveFilters\(\s*searchParams,\s*safeCategorySlug\s*\)/,
      'ListSidebarOne must pass safeCategorySlug to countSidebarActiveFilters'
    );
  });

  it('replaces literal rgba shadow colors in CompareWorkspace.module.css .floatingStickyDock with --rate-* tokens', () => {
    const compareCss = readFileSync(
      join(webSrcDir, 'components/compare/CompareWorkspace.module.css'),
      'utf8'
    );

    const dockSectionMatch = compareCss.match(
      /\.floatingStickyDock\s*\{[\s\S]*?\.floatingStickyProgressTrack/
    );
    assert.ok(dockSectionMatch, 'Must find .floatingStickyDock CSS block');
    const dockSection = dockSectionMatch[0];

    assert.doesNotMatch(
      dockSection,
      /\brgba\s*\(/i,
      '.floatingStickyDock base, elevated, and dark rules must not hardcode literal rgba(...) shadow colors'
    );
    assert.match(
      dockSection,
      /var\(--rate-bg-dark\)/,
      '.floatingStickyDock shadow tokens must reference shared --rate-bg-dark token'
    );
    assert.match(
      dockSection,
      /box-shadow:\s*var\(--rate-sticky-shadow\);/,
      '.floatingStickyDock base must consume --rate-sticky-shadow'
    );
    assert.match(
      dockSection,
      /box-shadow:\s*var\(--rate-sticky-shadow-elevated\);/,
      '.floatingStickyDock[data-elevated="true"] must consume --rate-sticky-shadow-elevated'
    );
    assert.match(
      dockSection,
      /:global\(:root\[data-bs-theme='dark'\]\)\s*\.floatingStickyDock/,
      '.floatingStickyDock must adapt shadow tokens for dark obsidian theme in CSS Modules pure mode'
    );
  });

  it('polishes horizontal scroll-snap, 44px touch targets, reduced-motion, and focus-visible on leaderboard and directory routes', () => {
    const leaderboardExplorerSrc = readFileSync(
      join(webSrcDir, 'components/leaderboard/LeaderboardExplorer.tsx'),
      'utf8'
    );
    const leaderboardCss = readFileSync(
      join(webSrcDir, 'components/leaderboard/LeaderboardExplorer.module.css'),
      'utf8'
    );
    const pickerSrc = readFileSync(
      join(webSrcDir, 'components/leaderboard/CategoryPickerPopover.tsx'),
      'utf8'
    );
    const pickerCss = readFileSync(
      join(
        webSrcDir,
        'components/leaderboard/CategoryPickerPopover.module.css'
      ),
      'utf8'
    );
    const hubFacadeSrc = readFileSync(
      join(webSrcDir, 'components/leaderboard/LeaderboardHubSsrFacade.tsx'),
      'utf8'
    );
    const businessViewSrc = readFileSync(
      join(webSrcDir, 'components/business/BusinessDirectoryView.tsx'),
      'utf8'
    );
    const businessFacadeSrc = readFileSync(
      join(webSrcDir, 'components/business/BusinessDirectorySsrFacade.tsx'),
      'utf8'
    );
    const categoriesClientSrc = readFileSync(
      join(webSrcDir, 'components/categories/CategoriesDirectoryClient.tsx'),
      'utf8'
    );
    const categoriesFacadeSrc = readFileSync(
      join(webSrcDir, 'components/categories/CategoriesDirectorySsrFacade.tsx'),
      'utf8'
    );
    const catalogPageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/smartphones/page.tsx'),
      'utf8'
    );
    const sortDropdownSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/components/catalog-sort-dropdown.tsx'),
      'utf8'
    );

    // 1. Leaderboard criterion & price segment strips: scroll-snap + 44px mobile touch targets.
    assert.match(leaderboardExplorerSrc, /snap-x snap-proximity/);
    assert.match(leaderboardExplorerSrc, /min-h-\[44px\] shrink-0 snap-start/);
    assert.match(leaderboardCss, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(leaderboardCss, /\.hubItemLink:focus-visible/);
    assert.match(pickerCss, /scroll-snap-type: x proximity;/);
    assert.match(pickerCss, /scroll-snap-align: start;/);
    assert.match(pickerCss, /min-height: 44px;/);
    assert.match(pickerCss, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(pickerSrc, /min-h-\[44px\] sm:min-h-9/);
    assert.match(hubFacadeSrc, /min-h-\[44px\] sm:min-h-9/);

    // 2. /businesses role filter strip & controls (live + SSR facade parity).
    for (const [label, src] of [
      ['BusinessDirectoryView.tsx', businessViewSrc],
      ['BusinessDirectorySsrFacade.tsx', businessFacadeSrc],
    ] as const) {
      assert.match(
        src,
        /snap-x snap-proximity[\s\S]{0,160}data-testid="business-directory-role-filters"/,
        `${label} role filter strip must enable horizontal scroll-snap on mobile`
      );
      assert.match(
        src,
        /min-h-\[44px\] shrink-0 snap-start sm:min-h-9/,
        `${label} role filter pills must preserve 44px mobile touch targets`
      );
      assert.match(
        src,
        /focus-visible:outline-focus-ring/,
        `${label} interactive controls must preserve focus-visible outlines`
      );
      assert.match(
        src,
        /motion-reduce:transition-none/,
        `${label} must honor prefers-reduced-motion`
      );
    }

    // 3. /categories macro-group filter strip (live + SSR facade parity).
    for (const [label, src] of [
      ['CategoriesDirectoryClient.tsx', categoriesClientSrc],
      ['CategoriesDirectorySsrFacade.tsx', categoriesFacadeSrc],
    ] as const) {
      assert.match(
        src,
        /snap-x snap-proximity/,
        `${label} macro-group filter strip must enable horizontal scroll-snap on mobile`
      );
      assert.match(
        src,
        /min-h-\[44px\] shrink-0 snap-start/,
        `${label} macro-group filter pills must enforce 44px mobile touch targets`
      );
      assert.match(
        src,
        /focus-visible:outline-\[var\(--rate-focus-ring\)\]/,
        `${label} macro-group pills must provide clean focus-visible outlines`
      );
      assert.match(
        src,
        /motion-reduce:transition-none/,
        `${label} macro-group pills must honor prefers-reduced-motion`
      );
    }

    // 4. Service & place directory filter strips + sort dropdown.
    for (const stripId of [
      'chains-sector-strip',
      'banks-type-strip',
      'hosting-providers-type-strip',
      'telecom-providers-type-strip',
    ]) {
      assert.match(
        catalogPageSrc,
        new RegExp(
          `snap-x snap-proximity[\\s\\S]{0,160}data-testid="${stripId}"`
        ),
        `Catalog strip ${stripId} must enable horizontal scroll-snap on mobile`
      );
    }
    assert.match(
      sortDropdownSrc,
      /min-h-\[44px\][\s\S]{0,280}motion-reduce:transition-none/,
      'CatalogSortDropdown trigger must enforce 44px mobile touch target and reduced-motion guard'
    );

    // 5. Zero em-dashes or en-dashes across all Wave E touched source files.
    const waveETouchedFiles = [
      'lib/item-relations-filters.ts',
      'lib/item-relations.ts',
      'app/[locale]/components/list-sidebar-one.tsx',
      'app/[locale]/components/catalog-sort-dropdown.tsx',
      'app/[locale]/smartphones/page.tsx',
      'components/deals/DealFinderWorkspace.tsx',
      'components/deals/DealFinderSsrFacade.tsx',
      'components/deals/LazyDealFinderWorkspace.tsx',
      'components/compare/CompareWorkspace.module.css',
      'components/leaderboard/CategoryPickerPopover.tsx',
      'components/leaderboard/CategoryPickerPopover.module.css',
      'components/leaderboard/LeaderboardExplorer.tsx',
      'components/leaderboard/LeaderboardExplorer.module.css',
      'components/leaderboard/LeaderboardHubShell.tsx',
      'components/leaderboard/LeaderboardHubSsrFacade.tsx',
      'components/business/BusinessDirectoryView.tsx',
      'components/business/BusinessDirectorySsrFacade.tsx',
      'components/categories/CategoriesDirectoryClient.tsx',
      'components/categories/CategoriesDirectorySsrFacade.tsx',
    ];
    for (const relPath of waveETouchedFiles) {
      const content = readFileSync(join(webSrcDir, relPath), 'utf8');
      assert.doesNotMatch(
        content,
        /[—–]|&mdash;|&ndash;/,
        `Em/en-dash found in ${relPath}`
      );
    }
  });
});
