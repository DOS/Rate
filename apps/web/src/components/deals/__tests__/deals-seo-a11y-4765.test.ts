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
import { pickClientMessages } from '../../../lib/client-messages';
import type { LiveCouponItem } from '../../../lib/live-coupons';
import DealFinderSsrFacade from '../DealFinderSsrFacade';
import DealFinderWorkspace from '../DealFinderWorkspace';
import LiveCouponsSsrFacade from '../LiveCouponsSsrFacade';
import LazyLiveCouponsSection from '../LazyLiveCouponsSection';
import LiveCouponsSection from '../LiveCouponsSection';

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

const SAMPLE_COUPONS: readonly LiveCouponItem[] = [
  {
    id: 'coupon-shopee-1',
    domain: 'shopee.vn',
    storeName: 'Shopee',
    code: 'SALE1212',
    description: '10% off up to 500K VND on orders from 300K VND',
    outboundUrl: 'https://shopee.vn/promo',
    expiresDateLabel: '31/12/2026',
  },
  {
    id: 'coupon-tiki-1',
    domain: 'tiki.vn',
    storeName: 'Tiki',
    code: 'TIKI30K',
    description: '30K VND off on orders from 399K VND',
    outboundUrl: 'https://tiki.vn/promo',
    expiresDateLabel: '15/12/2026',
  },
];

describe('/deals visible breadcrumb parity, coupon ARIA/live-region, and 44px budget slider (DOS/Rate#4765)', () => {
  it('renders visible hero breadcrumb matching BreadcrumbList JSON-LD in deals/page.tsx', () => {
    const pageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/deals/page.tsx'),
      'utf8'
    );
    const navMatch = pageSrc.match(
      /<nav[\s\S]*?data-testid="breadcrumb"[\s\S]*?<\/nav>/
    );
    assert.ok(
      navMatch,
      'deals/page.tsx must render visible <nav data-testid="breadcrumb">'
    );
    const nav = navMatch[0];
    assert.match(nav, /aria-label=\{t\('breadcrumbAriaLabel'\)\}/);
    assert.match(nav, /<ol\b/);
    assert.match(nav, /<IntentLink[\s\S]*?href="\/"/);
    assert.match(nav, /\{tNav\('home'\)\}/);
    assert.match(nav, /aria-current="page"/);
    assert.match(nav, /\{t\('pageTitle'\)\}/);
    assert.doesNotMatch(pageSrc, /[\u2013\u2014]|&[mn]dash;/i);
  });

  it('wires coupon store filter group, aria-pressed, store/code ARIA labels, and polite live region with 100% SSR/client parity', () => {
    for (const locale of ['en', 'vi'] as const) {
      const catalog = CATALOGS[locale];
      const dealsDict = catalog.deals as Record<string, string>;
      const messages = pickClientMessages(catalog, 'deals');

      const facadeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LiveCouponsSsrFacade, {
            coupons: SAMPLE_COUPONS,
          })
        )
      );
      const hostedClientHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LiveCouponsSection, {
            coupons: SAMPLE_COUPONS,
            onStatusMessageChange: () => {},
          })
        )
      );
      const lazyHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LazyLiveCouponsSection, {
            coupons: SAMPLE_COUPONS,
            ssrFallback: React.createElement(LiveCouponsSsrFacade, {
              coupons: SAMPLE_COUPONS,
            }),
          })
        )
      );

      // 100% initial SSR/client DOM parity when hosted inside LazyLiveCouponsSection
      assert.equal(
        facadeHtml
          .replace(' data-coupons-facade="true"', '')
          .replace(/\s+data-coupons-facade-copied-label="[^"]*"/g, ''),
        hostedClientHtml,
        `${locale}: LiveCouponsSsrFacade must match hosted LiveCouponsSection initial markup`
      );

      // Store filter group with localized aria-label and aria-pressed states
      assert.ok(
        facadeHtml.includes(
          `role="group" aria-label="${dealsDict.couponsStoreFilterAria}"`
        ),
        `${locale}: store filter row must have role="group" and localized aria-label`
      );
      assert.match(
        facadeHtml,
        /aria-pressed="true"[^>]*data-coupon-store="all"|data-coupon-store="all"[^>]*aria-pressed="true"/,
        `${locale}: All stores filter button must have aria-pressed="true"`
      );
      assert.match(
        facadeHtml,
        /aria-pressed="false"[^>]*data-coupon-store="shopee\.vn"|data-coupon-store="shopee\.vn"[^>]*aria-pressed="false"/,
        `${locale}: store filter button must have aria-pressed="false"`
      );

      // Descriptive store/code-specific aria-label on Copy & Apply controls
      const expectedCopyAria = dealsDict
        .couponsCopyAria!.replace('{code}', 'SALE1212')
        .replace('{store}', 'Shopee');
      const expectedApplyAria = dealsDict
        .couponsApplyAria!.replace('{code}', 'SALE1212')
        .replace('{store}', 'Shopee');
      assert.ok(
        facadeHtml.includes(`aria-label="${expectedCopyAria}"`),
        `${locale}: Copy button must include store/code-specific aria-label`
      );
      assert.ok(
        expectedCopyAria.includes(dealsDict.couponsCopyBtn!),
        `${locale}: Copy aria-label must preserve visible text (WCAG 2.5.3 Label in Name)`
      );
      assert.ok(
        facadeHtml.includes(`aria-label="${expectedApplyAria}"`),
        `${locale}: Apply link must include store/code-specific aria-label`
      );
      assert.ok(
        expectedApplyAria.includes(dealsDict.couponsApplyBtn!),
        `${locale}: Apply aria-label must preserve visible text (WCAG 2.5.3 Label in Name)`
      );

      // Persistent polite status live region lives once in LazyLiveCouponsSection outside the facade/chunk swap (DOS/Rate#4776)
      assert.equal(
        facadeHtml.includes('data-testid="live-coupons-status"'),
        false,
        `${locale}: LiveCouponsSsrFacade must not duplicate the persistent wrapper live region`
      );
      assert.equal(
        hostedClientHtml.includes('data-testid="live-coupons-status"'),
        false,
        `${locale}: hosted LiveCouponsSection must suppress its internal live region to prevent duplicate announcements`
      );
      assert.equal(
        (lazyHtml.match(/data-testid="live-coupons-status"/g) ?? []).length,
        1,
        `${locale}: LazyLiveCouponsSection must mount exactly one persistent live region`
      );
      assert.ok(
        lazyHtml.includes(
          'role="status" aria-live="polite" aria-atomic="true" class="sr-only" data-testid="live-coupons-status"></div>'
        ),
        `${locale}: empty polite status live region must render persistently on initial HTML`
      );

      // Standalone LiveCouponsSection (without wrapper callback) retains its own live region
      const copiedHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LiveCouponsSection, {
            coupons: SAMPLE_COUPONS,
            initialCopiedId: 'coupon-shopee-1',
          })
        )
      );
      const expectedAnnouncement = dealsDict
        .couponsCopiedAnnouncement!.replace('{code}', 'SALE1212')
        .replace('{store}', 'Shopee');
      assert.ok(
        facadeHtml.includes(
          `data-coupons-facade-copied-label="${expectedAnnouncement}"`
        ),
        `${locale}: facade Copy button must carry localized copied announcement for pre-hydration live region updates`
      );
      assert.ok(
        copiedHtml.includes(
          `data-testid="live-coupons-status">${expectedAnnouncement}</div>`
        ),
        `${locale}: standalone live region must announce copied code and store`
      );
      assert.doesNotMatch(copiedHtml, /[\u2013\u2014]|&[mn]dash;/i);
    }
  });

  it('raises mobile budget range input touch target to min-h-[44px] sm:h-9 inside filter sheet and toolbar trigger across facade and workspace', () => {
    const workspaceSrc = readFileSync(
      join(webSrcDir, 'components/deals/DealFinderWorkspace.tsx'),
      'utf8'
    );
    const sliderSrcMatch = workspaceSrc.match(
      /<input[\s\S]*?data-testid="deals-budget-slider"[\s\S]*?\/>/
    );
    assert.ok(
      sliderSrcMatch,
      'DealFinderWorkspace must define deals-budget-slider inside #dealsFilterSheet'
    );
    assert.match(
      sliderSrcMatch[0],
      /\bmin-h-\[44px\][^"]*\bsm:h-9\b[^"]*\bsm:min-h-9\b/,
      'DealFinderWorkspace: budget slider must enforce min-h-[44px] on mobile and sm:h-9 sm:min-h-9 on desktop'
    );

    for (const locale of ['en', 'vi'] as const) {
      const messages = pickClientMessages(CATALOGS[locale], 'deals');
      const facadeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(DealFinderSsrFacade, { products: [] })
        )
      );
      const clientHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(DealFinderWorkspace, { products: [] })
        )
      );

      for (const [label, html] of [
        ['DealFinderSsrFacade', facadeHtml],
        ['DealFinderWorkspace', clientHtml],
      ] as const) {
        const triggerMatch = html.match(
          /<button[^>]*data-testid="deals-filter-sheet-trigger"[^>]*>/
        );
        assert.ok(
          triggerMatch,
          `${locale}/${label}: filter drawer trigger must render`
        );
        assert.match(
          triggerMatch[0],
          /\bmin-h-\[44px\][^"]*\bsm:min-h-10\b/,
          `${locale}/${label}: filter trigger must enforce min-h-[44px] on mobile and sm:min-h-10 on desktop`
        );
      }
    }
  });
});
