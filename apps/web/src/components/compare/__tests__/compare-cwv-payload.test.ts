import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import viMessages from '../../../../locales/vi.json';
import enMessages from '../../../../locales/en.json';
import csMessages from '../../../../locales/cs.json';
import { pickClientMessages } from '@/lib/client-messages';
import {
  COMPARE_HOME_SPRITE_ICON_NAMES,
  COMPARE_ICON_NAMES,
  COMPARE_SPRITE_ICON_NAMES,
  CompareIcon,
  INLINE_COMPARE_ICON_NAMES,
  type CompareIconName,
} from '../CompareIcon';
import CompareWorkspace from '../CompareWorkspace';
import UseCaseWeightBar from '../UseCaseWeightBar';
import VersusMatchupSwitcher from '../VersusMatchupSwitcher';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

type Locale = 'vi' | 'en' | 'cs';

const MESSAGES_BY_LOCALE = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
} as const;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-compare-cwv-payload-3882',
};

function readWebSrc(relPath: string): string {
  return readFileSync(join(webSrcDir, relPath), 'utf8');
}

function collectNonTestSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectNonTestSourceFiles(full, out);
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function makePhone(
  slug: string,
  name: string,
  brand: string,
  price: number,
  userRating: number,
  expertScore10: number
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name,
    brand,
    model: name,
    category_id: 'smartphones',
    min_price: price,
    max_price: price + 1_000_000,
    offer_count: 3,
    weighted_rating: userRating,
    total_reviews: 42,
    authentic_review_count: 35,
    expert_rating: expertScore10,
    key_specs: {
      screen: '6.8 inch OLED 120Hz',
      chip: 'Flagship SoC',
      ram: '12 GB',
      storage: '256 GB',
      battery: '5000 mAh',
      camera: '200 MP',
    },
    metadata: {
      category_slug: 'smartphones',
      expert_score_10: expertScore10,
    },
    specifications: {
      display: { size: '6.8 inch', type: 'LTPO OLED' },
      hardware: { chipset: 'Flagship SoC', ram: '12 GB', storage: '256 GB' },
      camera: { main_camera: '200 MP OIS', front_camera: '12 MP' },
      battery: { capacity: '5000 mAh', wired_charging: '45W' },
      design: { dimensions: '162 x 78 x 8.2 mm', weight: '218 g' },
      cellular: { network_5g: true },
      connectivity: { wifi: 'Wi-Fi 7', bluetooth: '5.4' },
      multimedia: { loudspeaker: 'Stereo speakers' },
      availability: { announced: '2026', status: 'Available' },
      regulatory: { certifications: 'IP68' },
    },
  } as unknown as MasterProduct;
}

function runTests() {
  console.warn(
    'Testing /compare CWV payload & SVG icon guards (DOS/Rate#3882)...'
  );

  const versusPageSrc = readWebSrc('app/[locale]/compare/[versus]/page.tsx');
  const workspaceSrc = readWebSrc('components/compare/CompareWorkspace.tsx');
  const weightBarSrc = readWebSrc('components/compare/UseCaseWeightBar.tsx');
  const switcherSrc = readWebSrc(
    'components/compare/VersusMatchupSwitcher.tsx'
  );
  const iconSrc = readWebSrc('components/compare/CompareIcon.tsx');
  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  // 1. Source hygiene: zero em-dashes, en-dashes, or HTML dash entities.
  for (const [name, src] of [
    ['compare/[versus]/page.tsx', versusPageSrc],
    ['CompareWorkspace.tsx', workspaceSrc],
    ['UseCaseWeightBar.tsx', weightBarSrc],
    ['VersusMatchupSwitcher.tsx', switcherSrc],
    ['CompareIcon.tsx', iconSrc],
    ['compare-cwv-payload.test.ts', selfSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      `${name} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 2. Zero react-icons imports across ALL non-test files in compare components & routes.
  const ANY_REACT_ICONS_RE =
    /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s*\(\s*['"]react-icons(?:\/[^'"]+)?['"]\s*\)/;
  const compareFiles = [
    ...collectNonTestSourceFiles(join(webSrcDir, 'components/compare')),
    ...collectNonTestSourceFiles(join(webSrcDir, 'app/[locale]/compare')),
  ];
  assert.ok(
    compareFiles.length >= 6,
    'expected at least 6 compare source files to scan'
  );
  for (const fullPath of compareFiles) {
    const rel = relative(webSrcDir, fullPath);
    const src = readFileSync(fullPath, 'utf8');
    assert.doesNotMatch(
      src,
      ANY_REACT_ICONS_RE,
      `${rel} must not import react-icons (DOS/Rate#3882)`
    );
  }

  // 3. Zero eager <Link> imports or usages in CompareWorkspace.tsx, [versus]/page.tsx,
  //    UseCaseWeightBar.tsx, and VersusMatchupSwitcher.tsx.
  const EAGER_LINK_IMPORT_RE =
    /\bimport\s*\{[^}]*\bLink\b[^}]*\}\s*from\s*['"]@\/lib\/navigation['"]/;
  for (const [name, src] of [
    ['compare/[versus]/page.tsx', versusPageSrc],
    ['CompareWorkspace.tsx', workspaceSrc],
    ['UseCaseWeightBar.tsx', weightBarSrc],
    ['VersusMatchupSwitcher.tsx', switcherSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      EAGER_LINK_IMPORT_RE,
      `${name} must not import eager Link from @/lib/navigation`
    );
    assert.doesNotMatch(
      src,
      /<Link[\s>]/,
      `${name} must use <IntentLink> instead of eager <Link>`
    );
  }
  assert.match(
    versusPageSrc,
    /<IntentLink[\s>]/,
    'compare/[versus]/page.tsx must render <IntentLink> for leaderboard CTA'
  );
  assert.match(
    workspaceSrc,
    /<IntentLink[\s>]/,
    'CompareWorkspace.tsx must render <IntentLink> for compare links'
  );

  // 4. CompareIcon uses Object.hasOwn and reuses SpriteIcon + HomeSpriteIcon.
  assert.match(
    iconSrc,
    /\bObject\.hasOwn\s*\(\s*INLINE_COMPARE_ICONS\b/,
    'CompareIcon.tsx must guard inline icon lookups with Object.hasOwn'
  );
  assert.match(
    iconSrc,
    /\bSpriteIcon\b/,
    'CompareIcon.tsx must reuse SpriteIcon for /img/icons.svg glyphs'
  );
  assert.match(
    iconSrc,
    /\bHomeSpriteIcon\b/,
    'CompareIcon.tsx must reuse HomeSpriteIcon for /img/home-icons.svg glyphs'
  );
  assert.equal(
    COMPARE_ICON_NAMES.length,
    18,
    'CompareIcon must cover all 18 replaced Bootstrap icons'
  );

  // 5. Runtime SSR checks for all 18 CompareIcon glyphs and prototype-pollution safety.
  for (const name of COMPARE_SPRITE_ICON_NAMES) {
    const html = renderToStaticMarkup(
      React.createElement(CompareIcon, { name })
    );
    assert.match(
      html,
      /<svg\b[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"/,
      `CompareIcon(${name}) must render 16x16 aria-hidden svg`
    );
    assert.match(
      html,
      new RegExp(`<use href="/img/icons\\.svg\\?v=\\d+#rate-icon-${name}"`),
      `CompareIcon(${name}) must reference shared /img/icons.svg sprite`
    );
  }

  for (const name of COMPARE_HOME_SPRITE_ICON_NAMES) {
    const html = renderToStaticMarkup(
      React.createElement(CompareIcon, { name })
    );
    assert.match(
      html,
      /<svg\b[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"/,
      `CompareIcon(${name}) must render 16x16 aria-hidden svg`
    );
    assert.match(
      html,
      new RegExp(
        `<use href="/img/home-icons\\.svg\\?v=\\d+#home-icon-${name}"`
      ),
      `CompareIcon(${name}) must reference cached /img/home-icons.svg sprite`
    );
  }

  for (const name of INLINE_COMPARE_ICON_NAMES) {
    const html = renderToStaticMarkup(
      React.createElement(CompareIcon, { name })
    );
    assert.match(
      html,
      /<svg\b[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"/,
      `CompareIcon(${name}) must render 16x16 aria-hidden svg`
    );
    assert.match(
      html,
      /<path\b[^>]*d="[^"]+"/,
      `CompareIcon(${name}) must render inline SVG path`
    );
    assert.doesNotMatch(
      html,
      /<use\b/,
      `CompareIcon(${name}) inline icon must not emit broken <use> ref`
    );
  }

  const labeledIconHtml = renderToStaticMarkup(
    React.createElement(CompareIcon, {
      name: 'trophy',
      role: 'img',
      'aria-label': 'Leaderboard trophy',
    })
  );
  assert.match(labeledIconHtml, /aria-label="Leaderboard trophy"/);
  assert.doesNotMatch(
    labeledIconHtml,
    /aria-hidden="true"/,
    'Labeled CompareIcon must not set aria-hidden="true"'
  );

  for (const badName of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'hasOwnProperty',
  ]) {
    const html = renderToStaticMarkup(
      React.createElement(CompareIcon, {
        name: badName as unknown as CompareIconName,
      })
    );
    assert.equal(
      html,
      '',
      `CompareIcon must safely ignore prototype key "${badName}"`
    );
  }

  // 6. Runtime SSR verification across vi, en, cs for CompareWorkspace, UseCaseWeightBar,
  //    and VersusMatchupSwitcher.
  const phoneA = makePhone(
    'cwv-phone-alpha',
    'Alpha Phone Pro',
    'Alpha',
    24_990_000,
    4.6,
    8.8
  );
  const phoneB = makePhone(
    'cwv-phone-beta',
    'Beta Phone Ultra',
    'Beta',
    27_990_000,
    4.4,
    8.4
  );

  for (const locale of [
    'vi',
    'en',
    'cs',
  ] as const satisfies readonly Locale[]) {
    const messages = pickClientMessages(
      MESSAGES_BY_LOCALE[locale] as unknown as Record<string, unknown>,
      'compare'
    );

    const workspaceHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          SearchParamsContext.Provider,
          { value: new URLSearchParams() },
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(CompareWorkspace, {
              initialProducts: [phoneA, phoneB],
              catalogCandidates: [phoneA, phoneB],
              initialCategory: 'smartphones',
              hasExplicitSlugs: true,
              locale,
            })
          )
        )
      )
    );

    assert.match(
      workspaceHtml,
      /<use href="\/img\/icons\.svg\?v=\d+#rate-icon-chevronDown"/,
      `${locale}: CompareWorkspace must render chevronDown via /img/icons.svg`
    );
    assert.match(
      workspaceHtml,
      /<use href="\/img\/home-icons\.svg\?v=\d+#home-icon-search"/,
      `${locale}: CompareWorkspace must render search icon via /img/home-icons.svg`
    );
    assert.match(
      workspaceHtml,
      /data-testid="compare-combo-cart-link"/,
      `${locale}: CompareWorkspace must keep combo cart IntentLink`
    );
    assert.match(
      workspaceHtml,
      /href="\/compare\/cwv-phone-alpha-vs-cwv-phone-beta"/,
      `${locale}: CompareWorkspace must keep canonical 1v1 IntentLink`
    );
    assert.doesNotMatch(
      workspaceHtml,
      /\/10\b|thang 10/i,
      `${locale}: CompareWorkspace must render 5-star ratings only (zero /10)`
    );

    const weightBarHtml = renderToStaticMarkup(
      React.createElement(UseCaseWeightBar, {
        categorySlug: 'smartphones',
        availableCriteria: ['camera', 'battery', 'performance'],
        mode: 'custom',
        weights: { camera: 60, battery: 20, performance: 20 },
        showSliders: false,
        onToggleSliders: () => {},
        onSelectPreset: () => {},
        onUpdateWeight: () => {},
        onReset: () => {},
        locale,
        copy: {
          groupLabel: 'Use case',
          customizeBtn: 'Customize',
          customActiveBadge: 'Custom',
          resetBtn: 'Reset',
          normalizedSummaryPrefix: 'Weights:',
          officialKeepNote: 'Official rating unchanged',
        },
      })
    );
    assert.match(
      weightBarHtml,
      /<svg\b[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"/,
      `${locale}: UseCaseWeightBar must render accessible inline SVG icons`
    );

    const switcherHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          SearchParamsContext.Provider,
          { value: new URLSearchParams() },
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(VersusMatchupSwitcher, {
              currentSlugA: phoneA.slug,
              currentSlugB: phoneB.slug,
              categorySlug: 'smartphones',
              catalogCandidates: [phoneA, phoneB],
              locale,
            })
          )
        )
      )
    );
    assert.match(
      switcherHtml,
      /<svg\b[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"/,
      `${locale}: VersusMatchupSwitcher must render accessible inline SVG icon`
    );
  }

  console.log('✅ compare CWV payload suite passed (DOS/Rate#3882)');
}

runTests();
