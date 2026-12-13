import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { MasterProduct } from '../../../lib/rate-domain';
import UseCaseWeightBar, {
  type UseCaseWeightBarCopy,
} from '../UseCaseWeightBar';

type Locale = 'vi' | 'en' | 'cs';

const LEGACY_BOOTSTRAP_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'btn / btn-*',
    /(?:^|\s)btn(?:-(?:primary|secondary|success|danger|warning|dark|outline-\w+|sm|lg))?(?=\s|$)/,
  ],
  [
    'card-body / alert / alert-*',
    /\b(?:card-body|alert(?:-(?:light|danger|success|warning|info))?)\b/,
  ],
  [
    'form-control / form-select / form-label / form-range',
    /\bform-(?:control|select|label|check-input|range)\b/,
  ],
  [
    'container / row / g-*',
    /(?:^|\s)(?:container(?:-fluid)?|row|g-[0-5])(?=\s|$)/,
  ],
  ['col-* grid', /(?:^|\s)col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*(?=\s|$)/],
  [
    'd-flex / d-inline-flex / d-grid / d-block / d-none',
    /\bd-(?:inline-)?(?:flex|grid|block|none)\b/,
  ],
  [
    'flex-column / justify-content-* / align-items-* / flex-grow-1 / flex-shrink-0',
    /\b(?:flex-column|flex-md-row|flex-lg-row|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-success / bg-secondary / bg-opacity-*',
    /\bbg-(?:light|white|dark|success|danger|warning|secondary|opacity-\d+)\b/,
  ],
  [
    'text-dark / text-muted / text-secondary / text-danger / text-success / text-warning* / text-info / text-white*',
    /\btext-(?:dark|muted|secondary|danger|success|warning(?:-emphasis)?|info|white(?:-50)?|light|wrap|end|decoration-(?:none|line-through))\b/,
  ],
  [
    'mw-100 / w-100 / h-100 / rounded-3 / rounded-4 / rounded-full / shadow-sm / visually-hidden',
    /\b(?:mw-100|w-100|h-100|rounded-(?:circle|pill|full|3|4)|shadow-sm|visually-hidden)\b/,
  ],
  [
    'Bootstrap spacing / heading / font utilities',
    /(?:^|\s)(?:fw-(?:bold|semibold|medium)|h[1-6]|small|ms-[12]|me-[12]|pt-[23]|pb-[23]|py-2|p-[1-5]|p-md-[45]|mb-[0-5]|mt-[1-3]|gap-[123])(?=\s|$)/,
  ],
  [
    'border-top / border-bottom / border-secondary / border-opacity-*',
    /\bborder-(?:top|bottom|secondary|opacity-\d+)\b/,
  ],
  ['unguarded bg-card / border-input', /\b(?:bg-card|border-input)\b/],
];

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-2332',
};

const Provider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function extractHtmlClasses(html: string): string[] {
  const classes: string[] = [];
  const marker = 'class="';
  let cursor = 0;
  while (cursor < html.length) {
    const start = html.indexOf(marker, cursor);
    if (start === -1) break;
    const valStart = start + marker.length;
    const end = html.indexOf('"', valStart);
    if (end === -1) break;
    classes.push(html.slice(valStart, end));
    cursor = end + 1;
  }
  return classes;
}

function extractSourceClassStrings(src: string): string[] {
  const classes: string[] = [];
  for (const match of src.matchAll(/\bclassName\s*=\s*"([^"]*)"/g)) {
    classes.push(match[1] ?? '');
  }
  for (const match of src.matchAll(/\bclassName\s*=\s*\{([^}]*)\}/g)) {
    const expr = match[1] ?? '';
    for (const lit of expr.matchAll(/['"`]([^'"`]+)['"`]/g)) {
      classes.push(lit[1] ?? '');
    }
  }
  return classes;
}

function collectTagOpenings(html: string, tagName: string): string[] {
  const tags: string[] = [];
  const token = `<${tagName}`;
  let cursor = 0;
  while (cursor < html.length) {
    const idx = html.indexOf(token, cursor);
    if (idx === -1) break;
    const nextChar = html[idx + token.length] ?? '';
    if (
      nextChar !== ' ' &&
      nextChar !== '>' &&
      nextChar !== '/' &&
      nextChar !== '\n' &&
      nextChar !== '\t'
    ) {
      cursor = idx + token.length;
      continue;
    }
    const end = html.indexOf('>', idx);
    if (end === -1) break;
    tags.push(html.slice(idx, end + 1));
    cursor = end + 1;
  }
  return tags;
}

function readAttr(tagOpening: string, attrName: string): string | null {
  const marker = `${attrName}="`;
  const idx = tagOpening.indexOf(marker);
  if (idx === -1) return null;
  const valStart = idx + marker.length;
  const end = tagOpening.indexOf('"', valStart);
  if (end === -1) return null;
  return tagOpening.slice(valStart, end);
}

function hasBoolAttr(tagOpening: string, attrName: string): boolean {
  const padded = tagOpening.replace('>', ' >');
  return (
    padded.includes(` ${attrName} `) ||
    padded.includes(` ${attrName}=`) ||
    padded.includes(` ${attrName}>`)
  );
}

function assertCleanClasses(
  classStrings: readonly string[],
  context: string
): void {
  for (const cls of classStrings) {
    for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
      assert.doesNotMatch(
        cls,
        re,
        `${context}: class "${cls}" must not contain legacy pattern ${patternLabel}`
      );
    }
  }
}

function messagesFor(locale: Locale, scope: 'compare') {
  const full =
    locale === 'en' ? enMessages : locale === 'cs' ? csMessages : viMessages;
  return pickClientMessages(full as unknown as Record<string, unknown>, scope);
}

function makeWeightCopy(locale: Locale): UseCaseWeightBarCopy {
  const msgs = (
    locale === 'en' ? enMessages : locale === 'cs' ? csMessages : viMessages
  ).compare;
  return {
    groupLabel: msgs.useCaseLabel,
    customizeBtn: msgs.customWeightsBtn,
    customActiveBadge: msgs.customWeightsActive,
    resetBtn: msgs.resetWeightsBtn,
    normalizedSummaryPrefix: msgs.normalizedWeightsPrefix,
    officialKeepNote: msgs.officialScoreKeepNote,
  };
}

function makeCandidate(
  slug: string,
  name: string,
  categorySlug: string,
  minPrice: number | null
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name,
    brand: 'TestBrand',
    model: name,
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    authentic_review_count: 10,
    total_reviews: 12,
    min_price: minPrice,
    max_price: minPrice,
    merchant_count: 2,
    metadata: { category_slug: categorySlug },
  } as unknown as MasterProduct;
}

async function main() {
  console.warn(
    'UseCaseWeightBar & VersusMatchupSwitcher Tailwind CSS v4 suite (DOS/Rate#2332)'
  );

  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = { bar: 'bar' };
    };
  }
  const {
    default: VersusMatchupSwitcher,
    buildVersusMatchupHref,
    formatVersusPeerPriceBadge,
    isValidVersusPeerPair,
    resolveEffectivePeerSlugs,
    resolveVersusPreservedQuery,
    sanitizeVersusPeerPriceVnd,
  } = await import('../VersusMatchupSwitcher');

  const webSrcDir = join(__dirname, '..', '..', '..');
  const tailwindPath = join(webSrcDir, 'app/style/tailwind.css');
  const weightBarPath = join(
    webSrcDir,
    'components/compare/UseCaseWeightBar.tsx'
  );
  const switcherPath = join(
    webSrcDir,
    'components/compare/VersusMatchupSwitcher.tsx'
  );

  const tailwindSrc = readFileSync(tailwindPath, 'utf8');
  const weightBarSrc = readFileSync(weightBarPath, 'utf8');
  const switcherSrc = readFileSync(switcherPath, 'utf8');
  const selfSrc = readFileSync(__filename, 'utf8');

  // 1. tailwind.css registers directory-level @source globs covering both components.
  for (const expectedSource of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindSrc.includes(expectedSource),
      `tailwind.css must include ${expectedSource}`
    );
  }

  // 2. Zero em-dashes, en-dashes, or HTML dash entities across modified files.
  for (const [label, src] of [
    ['UseCaseWeightBar.tsx', weightBarSrc],
    ['VersusMatchupSwitcher.tsx', switcherSrc],
    ['tailwind.css', tailwindSrc],
    ['versus-controls-tailwind.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. Source-level checks: zero Bootstrap utilities, zero hardcoded hex colors, zero inline styles.
  const weightBarJsx = weightBarSrc.slice(
    weightBarSrc.indexOf('export default function UseCaseWeightBar')
  );
  const switcherJsx = switcherSrc.slice(
    switcherSrc.indexOf('export default function VersusMatchupSwitcher')
  );

  for (const [label, jsxSrc] of [
    ['UseCaseWeightBar.tsx', weightBarJsx],
    ['VersusMatchupSwitcher.tsx', switcherJsx],
  ] as const) {
    assertCleanClasses(extractSourceClassStrings(jsxSrc), label);
    const codeOnly = jsxSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      codeOnly,
      /#[0-9a-f]{3,8}/i,
      `${label} JSX must use semantic CSS tokens instead of hardcoded hex colors`
    );
    assert.doesNotMatch(
      codeOnly,
      /\bstyle=\{\{/,
      `${label} JSX must use Tailwind utilities instead of inline style objects`
    );
  }

  for (const token of [
    '<Button',
    'shadow-xs',
    'sr-only',
    'text-fg-primary',
    'text-fg-secondary',
    'text-ink-warning',
    'text-ink-danger',
    'bg-[var(--rate-glass-bg)]',
    'border-[var(--rate-glass-border)]',
    'bg-elevated',
    'border-border-subtle',
    'mb-[0px]!',
    'accent-brand',
    'focus-visible:outline-focus-ring',
  ]) {
    assert.ok(
      weightBarJsx.includes(token),
      `UseCaseWeightBar.tsx must include ${token}`
    );
  }

  for (const token of [
    '<Card',
    '<Button',
    '<Select',
    'bg-[var(--rate-glass-bg)]!',
    'border-[var(--rate-glass-border)]',
    'text-fg-primary',
    'text-fg-secondary',
    'text-ink-info!',
    'min-h-[44px]',
    'sm:min-h-9',
    'w-full',
  ]) {
    assert.ok(
      switcherJsx.includes(token),
      `VersusMatchupSwitcher.tsx must include ${token}`
    );
  }
  assert.ok(
    switcherJsx.includes('<Suspense') &&
      switcherSrc.includes('useSearchParams()'),
    'VersusMatchupSwitcher.tsx must wrap useSearchParams() inside a <Suspense> boundary'
  );

  // 4. VersusMatchupSwitcher pure helpers sanity checks.
  assert.equal(sanitizeVersusPeerPriceVnd(25_990_000, 'VND'), 25_990_000);
  assert.equal(sanitizeVersusPeerPriceVnd('0x100', 'VND'), 0);
  assert.equal(sanitizeVersusPeerPriceVnd(-5, 'VND'), 0);
  assert.equal(
    formatVersusPeerPriceBadge(25_990_000, {
      currency: 'VND',
      categorySlug: 'smartphones',
      locale: 'en',
    }),
    '26M'
  );
  assert.equal(formatVersusPeerPriceBadge(0), 'N/A');
  assert.equal(isValidVersusPeerPair('phone-a', 'phone-b'), true);
  assert.equal(
    isValidVersusPeerPair('phone-a-128gb', 'phone-a-256gb', {
      'phone-a-128gb': 'phone-a',
      'phone-a-256gb': 'phone-a',
    }),
    false
  );

  // 4b. Use-case preset & custom weight query preservation (DOS/Rate#3807).
  // Clean canonical URLs with no trailing ? when no active preset or weights exist.
  for (const emptySearch of [
    undefined,
    null,
    '',
    '?',
    new URLSearchParams(),
    new URLSearchParams('preset=default'),
    new URLSearchParams('preset=balanced'),
    new URLSearchParams('preset=unknown_junk'),
    new URLSearchParams('preset=__proto__'),
    new URLSearchParams('weights=camera:-10,battery:50'),
    new URLSearchParams('weights=anc:50,battery:50'),
    new URLSearchParams(
      'weights=camera:22,battery:16,display:14,performance:14,design:8,software:6,value:20'
    ),
    '?utm_source=facebook&fbclid=abc123&ref=nav&persona=gaming&w=gaming',
  ]) {
    assert.equal(
      resolveVersusPreservedQuery('smartphones', emptySearch),
      '',
      `Expected empty preserved query for ${String(emptySearch)}`
    );
    assert.equal(
      buildVersusMatchupHref(
        'iphone-16-pro-max',
        'galaxy-s25-ultra',
        'smartphones',
        emptySearch
      ),
      '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max',
      `Expected clean canonical href without trailing ? for ${String(emptySearch)}`
    );
  }

  // Active preset preservation (canonical & friendly aliases) across input shapes.
  assert.equal(
    buildVersusMatchupHref(
      'iphone-16-pro-max',
      'galaxy-s25-ultra',
      'smartphones',
      new URLSearchParams('preset=gaming')
    ),
    '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming'
  );
  assert.equal(
    buildVersusMatchupHref(
      'iphone-16-pro-max',
      'galaxy-s25-ultra',
      'smartphones',
      '?preset=photography&utm_source=tiktok&fbclid=xyz999&foo=bar'
    ),
    '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=camera',
    'Preserves canonicalized preset alias while stripping tracking and unrelated params'
  );
  assert.equal(
    buildVersusMatchupHref('macbook-pro-14', 'thinkpad-x1', 'laptops', {
      preset: ['business', 'gaming'],
      utm_campaign: 'spring',
    }),
    '/compare/macbook-pro-14-vs-thinkpad-x1?preset=office',
    'Resolves category-aware preset alias from record params and strips unrelated params'
  );
  assert.equal(
    buildVersusMatchupHref(
      'iphone-16-pro-max',
      'galaxy-s25-ultra',
      'smartphones',
      {
        get: (key: string) =>
          key === 'preset' ? 'endurance' : key === 'utm_source' ? 'ad' : null,
      }
    ),
    '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=endurance',
    'Supports duck-typed ReadonlyURLSearchParams getter interface'
  );

  // Active custom weights preservation, precedence over preset, and fallback on invalid weights.
  assert.equal(
    buildVersusMatchupHref(
      'iphone-16-pro-max',
      'galaxy-s25-ultra',
      'smartphones',
      new URLSearchParams('weights=camera:60,battery:40&gclid=12345&ref=home')
    ),
    '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?weights=camera%3A60%2Cbattery%3A40',
    'Preserves custom weights and strips unrelated query params'
  );
  assert.equal(
    buildVersusMatchupHref(
      'iphone-16-pro-max',
      'galaxy-s25-ultra',
      'smartphones',
      '?preset=gaming&weights=screen:50,battery:50&utm_medium=cpc'
    ),
    '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?weights=battery%3A50%2Cdisplay%3A50',
    'Canonicalizes legacy screen key in category criterion order and prioritizes valid custom weights over preset'
  );
  assert.equal(
    buildVersusMatchupHref(
      'iphone-16-pro-max',
      'galaxy-s25-ultra',
      'smartphones',
      '?weights=camera:-5&preset=gaming&tracking=1'
    ),
    '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming',
    'Falls back to valid preset when weights param is invalid'
  );

  // Preserves Item slug mapping alongside active query params and guards invalid pairs.
  assert.equal(
    buildVersusMatchupHref(
      'apple-iphone-16-128gb',
      'samsung-galaxy-s24-256gb',
      'smartphones',
      '?preset=gaming&utm_source=email',
      {
        'apple-iphone-16-128gb': 'apple-iphone-16',
        'samsung-galaxy-s24-256gb': 'samsung-galaxy-s24',
      }
    ),
    '/compare/apple-iphone-16-vs-samsung-galaxy-s24?preset=gaming'
  );
  assert.equal(
    buildVersusMatchupHref(
      'apple-iphone-16-128gb',
      'apple-iphone-16-256gb',
      'smartphones',
      '?preset=gaming',
      {
        'apple-iphone-16-128gb': 'apple-iphone-16',
        'apple-iphone-16-256gb': 'apple-iphone-16',
      }
    ),
    '',
    'Same-Item pair returns empty href even when preset is active'
  );

  // Hostile / throwing searchParams inputs never crash.
  const throwingGetter = {
    get: () => {
      throw new Error('boom');
    },
  };
  assert.equal(resolveVersusPreservedQuery('smartphones', throwingGetter), '');
  const throwingProxy = new Proxy(
    {},
    {
      get: () => {
        throw new Error('proxy boom');
      },
    }
  ) as Record<string, string>;
  assert.equal(resolveVersusPreservedQuery('smartphones', throwingProxy), '');

  // Long query strings (2048..8192 chars matching mergeUseCaseQueryIntoSearch) & >8192 cap.
  const longTracking = `utm_blob=${'a'.repeat(3000)}`;
  assert.equal(
    buildVersusMatchupHref(
      'iphone-16-pro-max',
      'galaxy-s25-ultra',
      'smartphones',
      `?${longTracking}&preset=gaming`
    ),
    '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming',
    'Preserves preset when tracking query exceeds 2048 chars within 8192-char bound'
  );
  assert.equal(
    buildVersusMatchupHref(
      'iphone-16-pro-max',
      'galaxy-s25-ultra',
      'smartphones',
      `?utm_blob=${'a'.repeat(8500)}&preset=gaming`
    ),
    '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max',
    'Drops query strings exceeding 8192-char DoS cap cleanly'
  );
  assert.equal(
    buildVersusMatchupHref(
      'iphone-16-pro-max',
      'galaxy-s25-ultra',
      'smartphones',
      '?utm_junk=foo\uD800&preset=gaming'
    ),
    '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming',
    'Isolates lone surrogates in unrelated tracking params without dropping valid preset'
  );

  // Duplicate keys, prototype/null-proto records, cross-category presets, and unsafe slugs.
  assert.equal(
    resolveVersusPreservedQuery(
      'smartphones',
      new URLSearchParams('preset=gaming&preset=camera')
    ),
    '?preset=gaming'
  );
  assert.equal(
    resolveVersusPreservedQuery(
      'smartphones',
      new URLSearchParams('preset=junk&preset=gaming')
    ),
    ''
  );
  assert.equal(
    resolveVersusPreservedQuery(
      'laptops',
      new URLSearchParams('preset=camera')
    ),
    '',
    'Strips preset that is not valid for the target category'
  );
  const nullProtoParams = Object.create(null) as Record<string, string>;
  nullProtoParams.preset = 'gaming';
  nullProtoParams.utm_source = 'newsletter';
  assert.equal(
    resolveVersusPreservedQuery('smartphones', nullProtoParams),
    '?preset=gaming'
  );
  const inheritedParams = Object.create({ preset: 'gaming' }) as Record<
    string,
    string
  >;
  assert.equal(resolveVersusPreservedQuery('smartphones', inheritedParams), '');
  assert.equal(
    resolveVersusPreservedQuery(
      'smartphones',
      Object.create(URLSearchParams.prototype) as URLSearchParams
    ),
    ''
  );
  for (const unsafeSlug of [
    'a?evil=1#frag',
    '../admin',
    'a\r\n',
    '__proto__',
    'constructor',
    'a..b',
    'a.',
  ]) {
    assert.equal(
      buildVersusMatchupHref(
        unsafeSlug,
        'galaxy-s25-ultra',
        'smartphones',
        '?preset=gaming'
      ),
      '',
      `Unsafe slug "${unsafeSlug}" must be rejected by buildVersusMatchupHref`
    );
  }
  assert.equal(
    buildVersusMatchupHref(
      123 as unknown as string,
      'galaxy-s25-ultra',
      'smartphones',
      '?preset=gaming'
    ),
    ''
  );
  assert.equal(
    buildVersusMatchupHref(
      'iphone-16-pro-max',
      'galaxy-s25-ultra',
      'smartphones',
      '?preset=gaming',
      throwingProxy
    ),
    '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming'
  );

  // 5. SSR rendering & interactive state verification across vi, en, cs.
  const smartphoneCriteria = [
    'camera',
    'display',
    'performance',
    'battery',
    'design',
    'value',
  ] as const;

  const candidates: MasterProduct[] = [
    makeCandidate(
      'iphone-16-pro-max',
      'iPhone 16 Pro Max',
      'smartphones',
      28_990_000
    ),
    makeCandidate(
      'galaxy-s25-ultra',
      'Galaxy S25 Ultra',
      'smartphones',
      26_490_000
    ),
    makeCandidate('pixel-9-pro', 'Pixel 9 Pro', 'smartphones', null),
    makeCandidate('macbook-pro-14', 'MacBook Pro 14', 'laptops', 39_990_000),
  ];

  const resolved = resolveEffectivePeerSlugs(
    candidates.slice(0, 3),
    'missing-slug',
    'galaxy-s25-ultra'
  );
  assert.equal(resolved.effectiveSlugA, 'iphone-16-pro-max');
  assert.equal(resolved.effectiveSlugB, 'galaxy-s25-ultra');

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const copy = makeWeightCopy(locale);
    const cmpMessages = messagesFor(locale, 'compare');

    // 5a. UseCaseWeightBar default light state.
    const defaultLightHtml = renderToStaticMarkup(
      React.createElement(UseCaseWeightBar, {
        categorySlug: 'smartphones',
        availableCriteria: [...smartphoneCriteria],
        mode: 'default',
        weights: {
          camera: 20,
          display: 18,
          performance: 20,
          battery: 17,
          design: 10,
          value: 15,
        },
        showSliders: false,
        onToggleSliders: () => {},
        onSelectPreset: () => {},
        onUpdateWeight: () => {},
        onReset: () => {},
        copy,
        locale,
        variant: 'light',
        testIdPrefix: 'cmp-weights',
      })
    );
    assertCleanClasses(
      extractHtmlClasses(defaultLightHtml),
      `${locale}: UseCaseWeightBar default light`
    );
    assert.ok(defaultLightHtml.includes('data-testid="cmp-weights-bar"'));
    assert.ok(defaultLightHtml.includes('role="group"'));
    assert.ok(
      defaultLightHtml.includes('data-testid="cmp-weights-preset-default"')
    );
    assert.ok(!defaultLightHtml.includes('data-testid="cmp-weights-reset"'));
    assert.ok(
      !defaultLightHtml.includes('data-testid="cmp-weights-sliders-panel"')
    );

    const defaultPresetBtn = collectTagOpenings(
      defaultLightHtml,
      'button'
    ).find(
      (tag) => readAttr(tag, 'data-testid') === 'cmp-weights-preset-default'
    );
    assert.ok(defaultPresetBtn, `${locale}: default preset button must render`);
    assert.equal(readAttr(defaultPresetBtn, 'aria-pressed'), 'true');

    // 5b. UseCaseWeightBar custom dark state with sliders open & trailingActions.
    const customDarkHtml = renderToStaticMarkup(
      React.createElement(UseCaseWeightBar, {
        categorySlug: 'smartphones',
        availableCriteria: [...smartphoneCriteria],
        mode: 'custom',
        weights: {
          camera: 60,
          display: 20,
          performance: 20,
          battery: 0,
          design: 0,
          value: 0,
        },
        showSliders: true,
        onToggleSliders: () => {},
        onSelectPreset: () => {},
        onUpdateWeight: () => {},
        onReset: () => {},
        copy,
        locale,
        variant: 'dark',
        slidersPanelId: 'custom-sliders-id',
        trailingActions: React.createElement(
          'button',
          { type: 'button', 'data-testid': 'trailing-action-btn' },
          'Export'
        ),
        testIdPrefix: 'versus-weights',
      })
    );
    assertCleanClasses(
      extractHtmlClasses(customDarkHtml),
      `${locale}: UseCaseWeightBar custom dark`
    );
    assert.ok(customDarkHtml.includes('data-testid="versus-weights-reset"'));
    assert.ok(customDarkHtml.includes('data-testid="versus-weights-summary"'));
    assert.ok(customDarkHtml.includes('role="status"'));
    assert.ok(
      customDarkHtml.includes('data-testid="versus-weights-sliders-panel"')
    );
    assert.ok(customDarkHtml.includes('id="custom-sliders-id"'));
    assert.ok(customDarkHtml.includes('data-testid="trailing-action-btn"'));
    assert.ok(customDarkHtml.includes('sr-only'));
    assert.ok(customDarkHtml.includes('text-ink-warning'));
    assert.ok(customDarkHtml.includes('bg-[var(--rate-glass-bg)]'));

    const toggleBtn = collectTagOpenings(customDarkHtml, 'button').find(
      (tag) => readAttr(tag, 'data-testid') === 'versus-weights-toggle-sliders'
    );
    assert.ok(toggleBtn);
    assert.equal(readAttr(toggleBtn, 'aria-expanded'), 'true');
    assert.equal(readAttr(toggleBtn, 'aria-controls'), 'custom-sliders-id');

    const rangeInputs = collectTagOpenings(customDarkHtml, 'input').filter(
      (tag) => readAttr(tag, 'type') === 'range'
    );
    assert.equal(
      rangeInputs.length,
      smartphoneCriteria.length,
      `${locale}: renders slider for every available criterion`
    );
    const labelTags = collectTagOpenings(customDarkHtml, 'label');
    for (const inputTag of rangeInputs) {
      const id = readAttr(inputTag, 'id');
      assert.ok(id, `${locale}: range slider has id`);
      assert.ok(
        readAttr(inputTag, 'aria-valuetext'),
        `${locale}: range slider #${id} has aria-valuetext`
      );
      assert.ok(
        labelTags.some((l) => readAttr(l, 'for') === id),
        `${locale}: range slider #${id} has matching <label for>`
      );
    }

    // 5c. UseCaseWeightBar light open sliders uses light tokens.
    const lightSlidersHtml = renderToStaticMarkup(
      React.createElement(UseCaseWeightBar, {
        categorySlug: 'smartphones',
        availableCriteria: [...smartphoneCriteria],
        mode: 'camera',
        weights: {
          camera: 40,
          display: 20,
          performance: 15,
          battery: 15,
          design: 5,
          value: 5,
        },
        showSliders: true,
        onToggleSliders: () => {},
        onSelectPreset: () => {},
        onUpdateWeight: () => {},
        onReset: () => {},
        copy,
        locale,
        variant: 'light',
      })
    );
    assert.ok(lightSlidersHtml.includes('bg-elevated'));
    assert.ok(lightSlidersHtml.includes('border-border-subtle'));
    assert.ok(lightSlidersHtml.includes('text-ink-danger'));

    // 5d. UseCaseWeightBar empty criteria fallback.
    const emptyTrailingHtml = renderToStaticMarkup(
      React.createElement(UseCaseWeightBar, {
        categorySlug: 'smartphones',
        availableCriteria: [],
        mode: 'default',
        weights: {},
        showSliders: false,
        onToggleSliders: () => {},
        onSelectPreset: () => {},
        onUpdateWeight: () => {},
        onReset: () => {},
        copy,
        locale,
        trailingActions: React.createElement('span', null, 'ActionOnly'),
      })
    );
    assertCleanClasses(
      extractHtmlClasses(emptyTrailingHtml),
      `${locale}: UseCaseWeightBar empty criteria trailing`
    );
    assert.ok(emptyTrailingHtml.includes('ActionOnly'));
    assert.ok(!emptyTrailingHtml.includes('use-case-weights-bar'));

    // 5e. VersusMatchupSwitcher SSR: same matchup disables launch button even with active preset query.
    const switcherSameHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          SearchParamsContext.Provider,
          { value: new URLSearchParams('preset=gaming&utm_source=fb') },
          React.createElement(
            Provider,
            { locale, messages: cmpMessages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(VersusMatchupSwitcher, {
              currentSlugA: 'iphone-16-pro-max',
              currentSlugB: 'galaxy-s25-ultra',
              categorySlug: 'smartphones',
              catalogCandidates: candidates,
              locale,
            })
          )
        )
      )
    );
    assertCleanClasses(
      extractHtmlClasses(switcherSameHtml),
      `${locale}: VersusMatchupSwitcher same pair`
    );
    assert.ok(switcherSameHtml.includes('data-slot="card"'));
    assert.ok(switcherSameHtml.includes('data-slot="button"'));
    assert.ok(switcherSameHtml.includes('bg-[var(--rate-glass-bg)]!'));
    assert.ok(switcherSameHtml.includes('border-[var(--rate-glass-border)]'));
    assert.ok(switcherSameHtml.includes('text-ink-info!'));
    assert.ok(!switcherSameHtml.includes('MacBook Pro 14'));
    assert.ok(switcherSameHtml.includes('Pixel 9 Pro (N/A)'));

    const selectTags = collectTagOpenings(switcherSameHtml, 'select');
    assert.equal(selectTags.length, 2, `${locale}: renders 2 matchup selects`);
    for (const selectTag of selectTags) {
      assert.ok(
        readAttr(selectTag, 'aria-label'),
        `${locale}: matchup select has aria-label`
      );
      assert.equal(
        readAttr(selectTag, 'data-slot'),
        'select',
        `${locale}: matchup select renders shadcn Select primitive`
      );
      const cls = readAttr(selectTag, 'class') ?? '';
      assert.ok(cls.includes('border-[var(--rate-input-border)]'));
      assert.ok(cls.includes('bg-surface'));
      assert.ok(cls.includes('text-fg-primary'));
      assert.ok(cls.includes('focus-visible:outline-focus-ring'));
    }

    const submitSameBtn = collectTagOpenings(switcherSameHtml, 'button').find(
      (tag) => readAttr(tag, 'type') === 'submit'
    );
    assert.ok(submitSameBtn);
    assert.equal(
      hasBoolAttr(submitSameBtn, 'disabled'),
      true,
      `${locale}: submit disabled when matchup equals current page`
    );

    // 5f. VersusMatchupSwitcher SSR: different resolved matchup enables launch button.
    const switcherDiffHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages: cmpMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(VersusMatchupSwitcher, {
            currentSlugA: 'pixel-9-pro',
            currentSlugB: 'galaxy-s25-ultra',
            categorySlug: 'smartphones',
            catalogCandidates: candidates.slice(0, 2),
            locale,
          })
        )
      )
    );
    const submitDiffBtn = collectTagOpenings(switcherDiffHtml, 'button').find(
      (tag) => readAttr(tag, 'type') === 'submit'
    );
    assert.ok(submitDiffBtn);
    assert.equal(
      hasBoolAttr(submitDiffBtn, 'disabled'),
      false,
      `${locale}: submit enabled when effective matchup differs from current`
    );

    // 5g. VersusMatchupSwitcher renders nothing when < 2 same-category peers.
    const switcherSingleHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          Provider,
          { locale, messages: cmpMessages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(VersusMatchupSwitcher, {
            currentSlugA: 'macbook-pro-14',
            currentSlugB: 'iphone-16-pro-max',
            categorySlug: 'laptops',
            catalogCandidates: candidates,
            locale,
          })
        )
      )
    );
    assert.equal(switcherSingleHtml, '');
  }

  console.warn(
    '✅ UseCaseWeightBar & VersusMatchupSwitcher Tailwind CSS v4 suite passed'
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
