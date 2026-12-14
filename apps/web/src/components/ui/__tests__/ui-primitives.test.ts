import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import { cn } from '@/lib/utils';
import BackToTop from '../../../app/[locale]/components/back-to-top';
import { Badge, badgeVariants } from '../badge';
import { Button, buttonVariants } from '../button';
import { Card, CardContent, CardFooter, CardHeader } from '../card';
import { Input } from '../input';
import { ListGroup, ListGroupItem } from '../list-group';
import { NavTabLink, NavTabs } from '../tabs';

function main() {
  console.warn('🧪 shadcn/ui primitives suite (DOS/Rate#1986)');

  // 1. cn() merges conflicting Tailwind classes cleanly while keeping arbitrary border width.
  assert.equal(
    cn('h-9 px-3.5 text-[13px]', 'h-10 px-[16px]'),
    'text-[13px] h-10 px-[16px]'
  );
  assert.equal(
    cn('border-[1px] border-solid border-border-strong', 'border-brand'),
    'border-[1px] border-solid border-brand'
  );

  // 2. Button enforces DESIGN.md Principle #5: var(--rate-radius-btn), never rounded-full.
  const variants = [
    'primary',
    'secondary',
    'outline-primary',
    'outline-success',
    'outline',
    'ghost',
    'success',
    'warning',
  ] as const;
  const sizes = ['sm', 'default', 'icon'] as const;

  for (const variant of variants) {
    for (const size of sizes) {
      const classes = buttonVariants({ variant, size });
      assert.ok(
        classes.includes('rounded-[var(--rate-radius-btn)]'),
        `Button (${variant}/${size}) must enforce var(--rate-radius-btn)`
      );
      assert.equal(
        classes.includes('rounded-full'),
        false,
        `Button (${variant}/${size}) must never use rounded-full`
      );
      assert.equal(
        /(?:^|\s)(?:border|bg-transparent|bg-success|text-success|p-0|p-1|pt-0)(?:\s|$)/.test(
          classes
        ),
        false,
        `Button (${variant}/${size}) must avoid colliding Bootstrap !important utilities`
      );
      assert.equal(
        /#[0-9a-f]{3,8}/i.test(classes),
        false,
        `Button (${variant}/${size}) must use --rate-* semantic color tokens instead of hardcoded hex literals`
      );
    }
  }

  assert.match(buttonVariants({ variant: 'primary' }), /\btext-brand-fg\b/);
  assert.match(
    buttonVariants({ variant: 'success' }),
    /\bbg-success-bg\b.*\btext-success-fg\b.*\bhover:bg-success-hover\b.*\bhover:text-success-fg\b/
  );
  assert.match(
    buttonVariants({ variant: 'outline', size: 'icon' }),
    /\bshrink-0\b/
  );
  const wrapSmClasses = buttonVariants({ size: 'sm', wrap: true });
  assert.match(wrapSmClasses, /(?:^|\s)whitespace-normal(?:\s|$)/);
  assert.match(wrapSmClasses, /(?:^|\s)h-auto(?:\s|$)/);
  assert.match(wrapSmClasses, /(?:^|\s)min-h-9(?:\s|$)/);
  assert.match(wrapSmClasses, /(?:^|\s)max-w-full(?:\s|$)/);
  assert.doesNotMatch(wrapSmClasses, /(?:^|\s)h-(?:9|10)(?:\s|$)/);

  const wrapDefaultClasses = buttonVariants({ size: 'default', wrap: true });
  assert.match(wrapDefaultClasses, /(?:^|\s)whitespace-normal(?:\s|$)/);
  assert.match(wrapDefaultClasses, /(?:^|\s)h-auto(?:\s|$)/);
  assert.match(wrapDefaultClasses, /(?:^|\s)min-h-10(?:\s|$)/);
  assert.match(wrapDefaultClasses, /(?:^|\s)max-w-full(?:\s|$)/);
  assert.doesNotMatch(wrapDefaultClasses, /(?:^|\s)h-(?:9|10)(?:\s|$)/);

  const wrapBtnHtml = renderToStaticMarkup(
    React.createElement(
      Button,
      { variant: 'outline', size: 'sm', wrap: true },
      'Long wrapped label'
    )
  );
  assert.match(wrapBtnHtml, /\bwhitespace-normal\b/);
  assert.match(wrapBtnHtml, /\bmin-h-9\b/);
  assert.doesNotMatch(wrapBtnHtml, /\bwrap=/);
  const surfaceBadgeClasses = cn(
    badgeVariants({ variant: 'success' }),
    'bg-surface'
  );
  assert.match(surfaceBadgeClasses, /\bbg-surface\b/);
  assert.doesNotMatch(surfaceBadgeClasses, /\bbg-status-good-bg\b/);

  const smBtnHtml = renderToStaticMarkup(
    React.createElement(
      Button,
      { variant: 'primary', size: 'sm' },
      'Canh gia that'
    )
  );
  assert.match(smBtnHtml, /<button\b/);
  assert.match(smBtnHtml, /data-slot="button"/);
  assert.match(smBtnHtml, /type="button"/);
  assert.match(smBtnHtml, /\bh-9\b/);
  assert.match(smBtnHtml, /rounded-\[var\(--rate-radius-btn\)\]/);

  const asChildHtml = renderToStaticMarkup(
    React.createElement(
      Button,
      { variant: 'outline', size: 'sm', asChild: true },
      React.createElement('a', { href: '#pdv-price-history' }, 'Price history')
    )
  );
  assert.match(asChildHtml, /^<a\b/);
  assert.match(asChildHtml, /data-slot="button"/);
  assert.match(asChildHtml, /href="#pdv-price-history"/);
  assert.match(asChildHtml, /\bh-9\b/);
  assert.doesNotMatch(asChildHtml, /\btype="button"/);

  const asChildExplicitTypeHtml = renderToStaticMarkup(
    React.createElement(
      Button,
      { variant: 'primary', size: 'sm', asChild: true, type: 'submit' },
      React.createElement('button', null, 'Submit')
    )
  );
  assert.match(asChildExplicitTypeHtml, /^<button\b/);
  assert.match(asChildExplicitTypeHtml, /\btype="submit"/);

  const asChildChildTypeHtml = renderToStaticMarkup(
    React.createElement(
      Button,
      { variant: 'primary', size: 'sm', asChild: true },
      React.createElement('button', { type: 'submit' }, 'Submit')
    )
  );
  assert.match(asChildChildTypeHtml, /^<button\b/);
  assert.match(asChildChildTypeHtml, /\btype="submit"/);

  // 3. Badge enforces unified 6px radius and semantic variants.
  for (const variant of [
    'default',
    'secondary',
    'brand',
    'info',
    'success',
    'warning',
    'danger',
    'outline',
  ] as const) {
    const classes = badgeVariants({ variant });
    assert.ok(
      classes.includes('rounded-[6px]'),
      `Badge (${variant}) must use 6px radius`
    );
    assert.equal(
      /(?:^|\s)(?:border|bg-transparent|bg-success|text-success|p-0|p-1)(?:\s|$)/.test(
        classes
      ),
      false,
      `Badge (${variant}) must avoid colliding Bootstrap !important utilities`
    );
    assert.equal(
      /#[0-9a-f]{3,8}/i.test(classes),
      false,
      `Badge (${variant}) must use --rate-* semantic color tokens instead of hardcoded hex literals`
    );
  }
  const badgeHtml = renderToStaticMarkup(
    React.createElement(Badge, { variant: 'warning' }, 'Chua du mau')
  );
  assert.match(badgeHtml, /data-slot="badge"/);
  assert.match(badgeHtml, /rounded-\[6px\]/);

  const badgeLinkHtml = renderToStaticMarkup(
    React.createElement(
      Badge,
      { variant: 'success', asChild: true },
      React.createElement('a', { href: '/merchants/1' }, 'Tin cay 95%')
    )
  );
  assert.match(badgeLinkHtml, /^<a\b/);
  assert.match(badgeLinkHtml, /data-slot="badge"/);
  assert.match(badgeLinkHtml, /rounded-\[6px\]/);

  // 4. Card enforces unified 14px radius across surfaces and semantic tones.
  const cardHtml = renderToStaticMarkup(
    React.createElement(
      Card,
      null,
      React.createElement(CardHeader, null, 'Header'),
      React.createElement(CardContent, null, 'Body'),
      React.createElement(CardFooter, null, 'Footer')
    )
  );
  assert.match(cardHtml, /data-slot="card"/);
  assert.match(cardHtml, /rounded-\[14px\]/);
  assert.match(cardHtml, /data-slot="card-header"/);
  assert.match(cardHtml, /data-slot="card-content"/);
  assert.match(cardHtml, /data-slot="card-footer"/);
  assert.match(cardHtml, /\bpt-\[0px\]/);
  assert.doesNotMatch(cardHtml, /class="[^"]*\bpt-0\b/);

  for (const tone of ['surface', 'elevated', 'success', 'danger'] as const) {
    const toneHtml = renderToStaticMarkup(
      React.createElement(Card, { tone }, tone)
    );
    assert.match(toneHtml, /data-slot="card"/);
    assert.match(toneHtml, /rounded-\[14px\]/);
    assert.doesNotMatch(
      toneHtml,
      /class="[^"]*(?:^|\s)(?:border|bg-transparent|bg-success)(?:\s|")/
    );
  }

  const tailwindCss = readFileSync(
    new URL('../../../app/style/tailwind.css', import.meta.url),
    'utf8'
  );
  for (const token of [
    '--color-brand-fg: var(--rate-brand-fg)',
    '--color-success-bg: var(--rate-success-bg)',
    '--color-success-hover: var(--rate-success-hover)',
    '--color-success-fg: var(--rate-success-fg)',
    '--color-ink-success: var(--rate-ink-success)',
    '--color-status-info-bg: var(--rate-status-info-bg)',
    '--color-status-info-fg: var(--rate-status-info-fg)',
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(tailwindCss.includes(token), `tailwind.css must expose ${token}`);
  }

  // 5. NavTabs / NavTabLink replace giant 999px pills with compact segmented tabs.
  const tabsHtml = renderToStaticMarkup(
    React.createElement(
      NavTabs,
      {
        'aria-label': 'Jump nav',
        ...({ 'data-testid': 'pdv-jump-nav' } as Record<string, string>),
      },
      React.createElement(NavTabLink, { href: '#specs-section' }, 'Specs'),
      React.createElement(NavTabLink, { href: '#offers-table' }, 'Offers')
    )
  );
  assert.match(tabsHtml, /<nav\b/);
  assert.match(tabsHtml, /data-slot="nav-tabs"/);
  assert.match(tabsHtml, /rounded-\[10px\]/);
  assert.match(tabsHtml, /p-\[4px\]/);
  assert.doesNotMatch(tabsHtml, /class="[^"]*\bp-1\b/);
  assert.match(tabsHtml, /data-slot="nav-tab"/);
  assert.match(tabsHtml, /rounded-\[6px\]/);
  assert.match(tabsHtml, /\bh-9\b/);
  assert.doesNotMatch(tabsHtml, /rounded-full|999px/);

  // 5b. Input enforces --rate-radius-btn, semantic tokens, and avoids Bootstrap collisions.
  const inputHtml = renderToStaticMarkup(
    React.createElement(Input, {
      placeholder: '/api/v1/rate/products',
      'aria-label': 'Endpoint path',
    })
  );
  assert.match(inputHtml, /<input\b/);
  assert.match(inputHtml, /data-slot="input"/);
  assert.match(inputHtml, /type="text"/);
  assert.match(inputHtml, /rounded-\[var\(--rate-radius-btn\)\]/);
  assert.doesNotMatch(
    inputHtml,
    /class="[^"]*(?:^|\s)(?:border|form-control|bg-transparent|p-0|p-1)(?:\s|")/
  );
  assert.doesNotMatch(inputHtml, /#[0-9a-f]{3,8}/i);

  // 6. Zero em-dashes or en-dashes across UI primitives and Phase 2A/2B/3A migrated files.
  for (const rel of [
    '../button.tsx',
    '../badge.tsx',
    '../card.tsx',
    '../input.tsx',
    '../list-group.tsx',
    '../tabs.tsx',
    '../../auth/RateAuthPortal.tsx',
    '../../developers/ApiPlaygroundClient.tsx',
    '../../compare/CompareTrayBar.tsx',
    '../../compare/CompareTrayBarContent.tsx',
    '../../compare/CompareWorkspace.tsx',
    '../../compare/UseCaseWeightBar.tsx',
    '../../compare/VersusInteractiveScoreboard.tsx',
    '../../compare/VersusMatchupSwitcher.tsx',
    '../../contact/CommunityQuarantineSubmitForm.tsx',
    '../../deals/DealFinderWorkspace.tsx',
    '../../elementary/ExportMenu.tsx',
    '../../home/HeroSearchInspector.tsx',
    '../../radar/RadarBadge.tsx',
    '../../product/PhoneCollapsible.tsx',
    '../../product/PlaceDetailsSection.tsx',
    '../../product/ProductCard.tsx',
    '../../product/item/ItemLazySizePanel.tsx',
    '../../reviews/JReviewsSection.tsx',
    '../../reviews/ReviewFormV2.tsx',
    '../../price-history/PriceHistorySection.tsx',
    '../../leaderboard/CategoryCatalogToolbar.tsx',
    '../../leaderboard/LeaderboardExplorer.tsx',
    '../../leaderboard/ProductLeaderboardBadges.tsx',
    '../../leaderboard/ProductOffersExplorer.tsx',
    '../../leaderboard/ProductValueCalculator.tsx',
    '../../../app/[locale]/compare/[versus]/page.tsx',
    '../../../app/[locale]/components/catalog-sort-dropdown.tsx',
    '../../../app/[locale]/components/list-sidebar-one.tsx',
    '../../../app/[locale]/components/range-slider.tsx',
    '../../../app/[locale]/components/footer/FooterDynamic.tsx',
    '../../../app/[locale]/components/footer-top.tsx',
    '../../../app/[locale]/components/back-to-top.tsx',
    '../../../app/[locale]/contact-us/page.tsx',
    '../../../app/[locale]/deals/page.tsx',
    '../../../app/[locale]/developers/page.tsx',
    '../../../app/[locale]/leaderboard/page.tsx',
    '../../../app/[locale]/not-found.tsx',
    '../../../app/[locale]/smartphones/page.tsx',
    '../../../app/[locale]/page.tsx',
    '../../../app/not-found.tsx',
    '../../../lib/utils.ts',
    '../../../app/style/tailwind.css',
  ] as const) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${rel} must contain zero em-dashes or en-dashes`
    );
  }

  // 7. RateAuthPortal (DOS/Rate#2141): Tailwind + shadcn/ui migration, mobile-first order, zero Bootstrap.
  const authPortalSrc = readFileSync(
    new URL('../../auth/RateAuthPortal.tsx', import.meta.url),
    'utf8'
  );
  for (const expectedToken of [
    '<Card',
    '<CardContent',
    '<Badge',
    '<Button',
    '<Input',
    'rate-surface-dark rate-ink-on-dark',
    'order-[1] flex lg:order-[2]',
    'order-[2] flex lg:order-[1]',
    'min-h-[24px]!',
    'id="rate-auth-fullname"',
    'id="rate-auth-email"',
    'id="rate-auth-password"',
    'id="rate-auth-confirm"',
    'id="rate-auth-otp"',
    'data-slot="link"',
    'export function sanitizeAuthRedirectTarget',
  ]) {
    assert.ok(
      authPortalSrc.includes(expectedToken),
      `RateAuthPortal.tsx must include ${expectedToken}`
    );
  }
  for (const [label, re] of [
    ['btn-*', /\bbtn-/],
    ['form-control', /\bform-control\b/],
    ['form-label', /\bform-label\b/],
    ['card-body', /\bcard-body\b/],
    ['rounded-pill / rounded-full', /\brounded-(?:pill|full)\b/],
    ['alert-danger / alert-success', /\balert-(?:danger|success)\b/],
    ['bg-light / bg-white / bg-dark', /\bbg-(?:light|white|dark)\b/],
    ['text-dark / text-muted', /\btext-(?:dark|muted)\b/],
    ['d-flex / d-inline-flex', /\bd-(?:inline-)?flex\b/],
    ['col-lg-*', /\bcol-lg-/],
    ['Bootstrap order-1 / order-2', /\border-[12]\b/],
    ['hardcoded hex color', /#[0-9a-f]{3,8}/i],
  ] as const) {
    assert.doesNotMatch(
      authPortalSrc,
      re,
      `RateAuthPortal.tsx must not contain legacy pattern: ${label}`
    );
  }

  // 8. RootNotFound, Locale NotFound, and ContactUsPage (DOS/Rate#2151): Tailwind + shadcn/ui migration.
  for (const expectedCssToken of [
    '.nf-wrap',
    '.nf-h1',
    '.nf-lead',
    '.nf-row',
    '.nf-cta',
    '.nf-btn-o',
    '.nf-nav',
    '.nf-lbl',
    '.nf-chip',
    'bg-brand',
    'text-brand-fg',
    'rounded-[var(--rate-radius-btn)]',
    'bg-elevated',
    'text-fg-primary!',
    'text-fg-secondary!',
  ]) {
    assert.ok(
      tailwindCss.includes(expectedCssToken),
      `tailwind.css must define ${expectedCssToken} for compact RootNotFound`
    );
  }

  const rootNotFoundSrc = readFileSync(
    new URL('../../../app/not-found.tsx', import.meta.url),
    'utf8'
  );
  for (const expectedToken of [
    'nf-wrap',
    'nf-h1',
    'nf-lead',
    'nf-row',
    'nf-cta',
    'nf-nav',
    'nf-lbl',
    'nf-chip',
    'data-slot="link"',
  ]) {
    assert.ok(
      rootNotFoundSrc.includes(expectedToken),
      `app/not-found.tsx must include ${expectedToken}`
    );
  }
  assert.equal(
    /components\/ui\//.test(rootNotFoundSrc),
    false,
    'app/not-found.tsx must stay ultra-compact without importing shadcn/ui client wrappers'
  );

  const localeNotFoundSrc = readFileSync(
    new URL('../../../app/[locale]/not-found.tsx', import.meta.url),
    'utf8'
  );
  for (const expectedToken of [
    '<Card',
    '<CardContent',
    '<Badge',
    'bg-canvas',
    'nf-h1',
    'nf-lead',
    'nf-cta',
    'nf-btn-o',
    'nf-nav',
    'nf-chip',
    'data-slot="link"',
    'text-fg-secondary!',
  ]) {
    assert.ok(
      localeNotFoundSrc.includes(expectedToken),
      `app/[locale]/not-found.tsx must include ${expectedToken}`
    );
  }

  const contactUsSrc = readFileSync(
    new URL('../../../app/[locale]/contact-us/page.tsx', import.meta.url),
    'utf8'
  );
  for (const expectedToken of [
    '<Card',
    '<CardContent',
    '<Badge',
    '<Button',
    'rate-surface-dark rate-ink-on-dark',
    'bg-canvas',
    'text-fg-primary!',
    'text-fg-secondary!',
  ]) {
    assert.ok(
      contactUsSrc.includes(expectedToken),
      `app/[locale]/contact-us/page.tsx must include ${expectedToken}`
    );
  }

  for (const [fileLabel, src] of [
    ['app/not-found.tsx', rootNotFoundSrc],
    ['app/[locale]/not-found.tsx', localeNotFoundSrc],
    ['app/[locale]/contact-us/page.tsx', contactUsSrc],
  ] as const) {
    for (const [label, re] of [
      ['btn / btn-*', /(?:^|[\s"'])btn(?:-|\b)/],
      ['rounded-pill / rounded-full', /\brounded-(?:pill|full)\b/],
      ['card-body', /\bcard-body\b/],
      ['bg-light / bg-white / bg-dark', /\bbg-(?:light|white|dark)\b/],
      ['text-dark / text-muted / text-white', /\btext-(?:dark|muted|white)\b/],
      ['d-flex / d-inline-flex', /\bd-(?:inline-)?flex\b/],
      [
        'row / container / col-lg-*',
        /(?:^|[\s"'])(?:row|container|col-lg-[\w-]+)(?=[\s"'])/,
      ],
      ['Bootstrap order-1 / order-2', /\border-[12]\b/],
      ['hardcoded hex color', /#[0-9a-f]{3,8}/i],
    ] as const) {
      const target =
        label === 'hardcoded hex color'
          ? src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
          : src;
      assert.doesNotMatch(
        target,
        re,
        `${fileLabel} must not contain legacy pattern: ${label}`
      );
    }
  }

  // 9. ListSidebarOne & RangeSlider (DOS/Rate#2159): Tailwind + shadcn/ui + CSS module migration, zero Bootstrap.
  const listSidebarCss = readFileSync(
    new URL(
      '../../../app/[locale]/components/list-sidebar-one.module.css',
      import.meta.url
    ),
    'utf8'
  );
  for (const expectedCssToken of [
    '.drawer',
    '.head',
    '.body',
    '.trigger',
    '.h3',
    '.seg',
    '.chips',
    '.chipLbl',
  ]) {
    assert.ok(
      listSidebarCss.includes(expectedCssToken),
      `list-sidebar-one.module.css must define ${expectedCssToken} for ListSidebarOne`
    );
  }
  assert.equal(
    listSidebarCss.includes('.backdrop'),
    false,
    'list-sidebar-one.module.css must remove manual .backdrop (replaced by native dialog::backdrop in Sheet)'
  );
  assert.doesNotMatch(
    listSidebarCss,
    /\.trigger:hover\s*\{[^}]*var\(--rate-brand-bg\)/,
    'list-sidebar-one.module.css .trigger:hover must not use translucent --rate-brand-bg'
  );
  assert.match(
    listSidebarCss,
    /\.trigger:hover\s*\{[^}]*background-color:\s*var\(--rate-bg-elevated\);/,
    'list-sidebar-one.module.css .trigger:hover must use opaque --rate-bg-elevated'
  );
  assert.match(
    listSidebarCss,
    /\.trigger:focus-visible\s*\{[^}]*background-color:\s*var\(--rate-bg-surface\);/,
    'list-sidebar-one.module.css .trigger:focus-visible must preserve opaque --rate-bg-surface'
  );

  const listSidebarSrc = readFileSync(
    new URL(
      '../../../app/[locale]/components/list-sidebar-one.tsx',
      import.meta.url
    ),
    'utf8'
  );
  for (const expectedToken of [
    '<Input',
    '<Button',
    '<Badge',
    '<Sheet',
    '<SheetHeader',
    '<SheetTitle',
    '<SheetBody',
    'data-slot="link"',
    'data-testid="filter-drawer-close"',
    'data-testid="filter-drawer-trigger"',
    'data-testid="sidebar-chain-sector-facets"',
    'data-testid="sidebar-place-location-facets"',
    'data-testid="sidebar-place-province-facets"',
    'data-testid="sidebar-place-district-facets"',
    'styles.drawer',
    'styles.seg',
    'styles.chips',
  ]) {
    assert.ok(
      listSidebarSrc.includes(expectedToken),
      `list-sidebar-one.tsx must include ${expectedToken}`
    );
  }

  const rangeSliderSrc = readFileSync(
    new URL(
      '../../../app/[locale]/components/range-slider.tsx',
      import.meta.url
    ),
    'utf8'
  );
  for (const expectedToken of [
    'text-fg-secondary',
    'text-fg-primary!',
    'tabular-nums',
  ]) {
    assert.ok(
      rangeSliderSrc.includes(expectedToken),
      `range-slider.tsx must include ${expectedToken}`
    );
  }

  for (const [fileLabel, src] of [
    ['app/[locale]/components/list-sidebar-one.tsx', listSidebarSrc],
    ['app/[locale]/components/range-slider.tsx', rangeSliderSrc],
  ] as const) {
    for (const [label, re] of [
      ['btn / btn-*', /(?:^|[\s"'`])btn(?:-|\b)/],
      [
        'form-control / form-check* / form-group / form-border',
        /\bform-(?:control|checks?|group|border)\b/,
      ],
      ['offcanvas* / largeshow', /\b(?:offcanvas(?:-[\w-]+)?|largeshow)\b/],
      [
        'rounded-1 / rounded-pill / rounded-full',
        /\brounded-(?:1|pill|full)\b/,
      ],
      ['d-flex / d-grid / d-lg-none', /\bd-(?:flex|grid|lg-none)\b/],
      [
        'justify-content-* / align-items-*',
        /\b(?:justify-content|align-items)-[\w-]+/,
      ],
      [
        'text-dark / text-muted / fw-medium / full-width',
        /\b(?:text-dark|text-muted|fw-medium|full-width)\b/,
      ],
      [
        'row / col-*',
        /(?:^|[\s"'`])(?:row|col-(?:\d+|md-|lg-|xl-)[\w-]*)(?=[\s"'`])/,
      ],
      ['Bootstrap order-1 / order-2', /\border-[12]\b/],
      ['hardcoded hex color', /#[0-9a-f]{3,8}/i],
    ] as const) {
      const target =
        label === 'hardcoded hex color'
          ? src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
          : src;
      assert.doesNotMatch(
        target,
        re,
        `${fileLabel} must not contain legacy pattern: ${label}`
      );
    }
  }

  // 10. ListGroup / ListGroupItem (DOS/Rate#2181): replace Bootstrap list-group with Tailwind + --rate-* tokens.
  const listGroupHtml = renderToStaticMarkup(
    React.createElement(
      ListGroup,
      { role: 'listbox' },
      React.createElement(
        ListGroupItem,
        { asChild: true, divider: true },
        React.createElement(
          'button',
          { type: 'button', role: 'option', 'aria-selected': false },
          'iPhone 16 Pro Max'
        )
      ),
      React.createElement(
        ListGroupItem,
        { density: 'compact', tone: 'active' },
        'Galaxy S25 Ultra'
      )
    )
  );
  assert.match(listGroupHtml, /data-slot="list-group"/);
  assert.match(listGroupHtml, /data-slot="list-group-item"/);
  assert.match(listGroupHtml, /<button\b/);
  assert.match(listGroupHtml, /\bmin-h-\[44px\]/);
  assert.match(listGroupHtml, /focus-visible:outline-offset-\[-2px\]!/);
  assert.match(listGroupHtml, /\bbg-brand-bg\b/);
  assert.doesNotMatch(
    listGroupHtml,
    /class="[^"]*(?:^|\s)(?:list-group|list-group-item|list-group-flush|list-group-item-action|border|p-0|bg-light)(?:\s|")/
  );
  assert.doesNotMatch(listGroupHtml, /#[0-9a-f]{3,8}/i);

  for (const rel of [
    '../../compare/CompareWorkspace.tsx',
    '../../home/HeroSearchInspector.tsx',
  ] as const) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(
      src,
      /(?:^|[\s"'`])list-group(?:-(?:flush|item|item-action))?(?=[\s"'`])/,
      `${rel} must not contain legacy Bootstrap list-group classes`
    );
  }

  // 11. FooterDynamic, FooterTop, and BackToTop (DOS/Rate#2221): compact @layer components + --rate-* tokens, >= 44px mobile touch targets, zero Bootstrap.
  for (const expectedCssToken of [
    '.ft {',
    '.ft-wrap-fluid',
    '.ft-wrap',
    '.ft-grid',
    '.ft-hd',
    '.ft-menu',
    '.ft-menu a',
    '.ft-menu a:hover',
    '.ft-menu a:focus-visible',
    '.ft-soc',
    '.ft-cta',
    '.ft-cta-btn',
    '.ft-cta-btn-p',
    '.ft-cta-btn-o',
    '.ft-cta-lnk',
    '.ft-top',
    'min-height: 44px',
    'min-width: 44px',
    'height: 44px',
    'width: 44px',
    'var(--rate-bg-elevated)',
    'var(--rate-bg-canvas)',
    'var(--rate-bg-surface)',
    'var(--rate-brand)',
    'var(--rate-brand-fg)',
    'var(--rate-fg-primary)',
    'var(--rate-fg-secondary)',
    'var(--rate-focus-ring)',
    'letter-spacing: 0.04em !important',
    'margin: 0 !important',
    "[data-bs-theme='dark'] .ft",
  ]) {
    assert.ok(
      tailwindCss.includes(expectedCssToken),
      `tailwind.css must define ${expectedCssToken}`
    );
  }
  assert.equal(
    /#[0-9a-f]{3,8}/i.test(
      tailwindCss.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    ),
    false,
    'tailwind.css must use --rate-* tokens instead of hardcoded hex colors'
  );

  const backToTopHtml = renderToStaticMarkup(
    React.createElement(
      NextIntlClientProvider as React.ComponentType<
        Omit<
          React.ComponentProps<typeof NextIntlClientProvider>,
          'children'
        > & { children?: React.ReactNode }
      >,
      {
        locale: 'en',
        timeZone: 'Asia/Ho_Chi_Minh',
        messages: { rate: { nav: { backToTop: 'Back to top' } } },
      },
      React.createElement(BackToTop)
    )
  );
  assert.match(backToTopHtml, /<button\b/);
  assert.match(backToTopHtml, /data-slot="button"/);
  assert.match(backToTopHtml, /aria-label="Back to top"/);
  assert.match(backToTopHtml, /title="Back to top"/);
  assert.match(backToTopHtml, /\bft-top\b/);
  assert.match(backToTopHtml, /\bhidden\b/);
  assert.doesNotMatch(
    backToTopHtml,
    /\b(?:top-scroll|backIcon|ti-arrow-up|d-flex|d-none|rounded-full)\b/
  );

  const footerDynamicSrc = readFileSync(
    new URL(
      '../../../app/[locale]/components/footer/FooterDynamic.tsx',
      import.meta.url
    ),
    'utf8'
  );
  for (const expectedToken of [
    '<footer',
    'skin-dark-footer',
    'footer-widget',
    'footer-menu',
    'social-link',
    'data-slot="link"',
    'tone="ink"',
    'className="skin-dark-footer ft"',
    'className="ft-hd"',
    'className="footer-menu ft-menu"',
    'className="social-link ft-soc"',
    'aria-label=',
  ]) {
    assert.ok(
      footerDynamicSrc.includes(expectedToken),
      `FooterDynamic.tsx must include ${expectedToken}`
    );
  }

  const footerTopSrc = readFileSync(
    new URL('../../../app/[locale]/components/footer-top.tsx', import.meta.url),
    'utf8'
  );
  for (const expectedToken of [
    '<section',
    'rate-footer-cta',
    'aria-labelledby="rate-footer-cta-title"',
    'id="rate-footer-cta-title"',
    'data-slot="button"',
    'data-slot="link"',
    'className="rate-footer-cta ft-cta"',
    'className="ft-cta-btn ft-cta-btn-p"',
    'className="ft-cta-btn ft-cta-btn-o"',
    'className="ft-cta-lnk"',
  ]) {
    assert.ok(
      footerTopSrc.includes(expectedToken),
      `footer-top.tsx must include ${expectedToken}`
    );
  }

  const backToTopSrc = readFileSync(
    new URL(
      '../../../app/[locale]/components/back-to-top.tsx',
      import.meta.url
    ),
    'utf8'
  );
  for (const expectedToken of [
    '<button',
    'data-slot="button"',
    'sr-only focus:not-sr-only',
    "aria-label={t('backToTop')}",
    "title={t('backToTop')}",
    "'ft-top'",
    'className="ft-top-icon"',
  ]) {
    assert.ok(
      backToTopSrc.includes(expectedToken),
      `back-to-top.tsx must include ${expectedToken}`
    );
  }

  for (const [fileLabel, src] of [
    ['app/[locale]/components/footer/FooterDynamic.tsx', footerDynamicSrc],
    ['app/[locale]/components/footer-top.tsx', footerTopSrc],
    ['app/[locale]/components/back-to-top.tsx', backToTopSrc],
  ] as const) {
    for (const [label, re] of [
      ['btn / btn-*', /(?:^|[\s"'`])btn(?:-|\b)/],
      [
        'container / row / g-4',
        /(?:^|[\s"'`])(?:container(?:-fluid)?|row|g-4)(?=[\s"'`])/,
      ],
      [
        'col-* / offset-*',
        /(?:^|[\s"'`])(?:col-(?:\d+|md-|lg-|xl-)|offset-(?:md|lg)-)[\w-]*/,
      ],
      ['d-flex / d-none / d-inline-flex', /\bd-(?:flex|none|inline-flex)\b/],
      [
        'justify-content-* / align-items-*',
        /\b(?:justify-content|align-items)-[\w-]+/,
      ],
      [
        'Legacy spacing / font / image classes',
        /\b(?:fw-semibold|pe-xl-4|py-5|mb-2|mb-5|mb-md-5|mb-lg-0|img-fluid|text-pri|text-muted|text-dark|text-white)\b/,
      ],
      ['h4 utility class', /(?:^|[\s"'`])h4(?=[\s"'`])/],
      [
        'Legacy footer / scroll classes',
        /\b(?:top-scroll|backIcon|ti-arrow-up|footerLogo|footerText|footerSocialwrap|footersocial|widget-title|contactInfowrap|singleinfo|rate-footer-cta-(?:desc|actions|links))\b/,
      ],
      [
        'Legacy rate-footer-cta-title class',
        /className="[^"]*\brate-footer-cta-title\b/,
      ],
      ['rounded-full / rounded-pill', /\brounded-(?:full|pill)\b/],
      ['hardcoded hex color', /#[0-9a-f]{3,8}/i],
    ] as const) {
      const target =
        label === 'hardcoded hex color'
          ? src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
          : src;
      assert.doesNotMatch(
        target,
        re,
        `${fileLabel} must not contain legacy pattern: ${label}`
      );
    }
  }

  console.warn('✅ shadcn/ui primitives suite passed');
}

main();
