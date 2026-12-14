import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { LiveCouponItem } from '../../../lib/live-coupons';
import LiveCouponsSection from '../LiveCouponsSection';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(here, '..', '..', '..');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
} as const;

const sampleCoupons: LiveCouponItem[] = [
  {
    id: 'coupon-shopee-1',
    domain: 'shopee.vn',
    storeName: 'Shopee',
    code: 'SALE1212',
    description: '10% off up to 500K VND on orders from 300K VND',
    outboundUrl: 'https://shopee.vn',
    expiresDateLabel: '31/12/2026',
  },
  {
    id: 'coupon-tiki-1',
    domain: 'tiki.vn',
    storeName: 'Tiki',
    code: 'TIKI30K',
    description: '30K VND off on orders from 399K VND',
    outboundUrl: 'https://tiki.vn',
    expiresDateLabel: '15/12/2026',
  },
];

describe('/deals desktop CLS and accessibility regression guards (DOS/Rate#3894)', () => {
  const dealsPageSrc = readFileSync(
    path.join(webSrcDir, 'app/[locale]/deals/page.tsx'),
    'utf8'
  );
  const couponsSrc = readFileSync(
    path.join(webSrcDir, 'components/deals/LiveCouponsSection.tsx'),
    'utf8'
  );

  test('deals hero row uses non-wrapping breakpoint layout so font swap cannot snap CTA bar across rows', () => {
    // Previously flex-wrap on the outer hero row caused the 3-button CTA bar
    // to wrap onto row 2 with fallback font and jump 760px onto row 1 when
    // Inter loaded (desktop CLS 0.601).
    const heroCardMatch = dealsPageSrc.match(
      /<Card className="rate-scoreboard-dark[\s\S]*?<\/Card>/
    );
    assert.ok(heroCardMatch, 'deals/page.tsx must render hero Card');
    const heroCard = heroCardMatch[0];

    assert.match(
      heroCard,
      /flex flex-col gap-\[16px\] xl:flex-row xl:items-center xl:justify-between/,
      'hero outer container must switch from flex-col to xl:flex-row without outer flex-wrap'
    );
    assert.doesNotMatch(
      heroCard,
      /flex flex-wrap items-center justify-between gap-\[16px\]/,
      'hero outer container must not use flex-wrap that causes desktop CLS on font load'
    );
    assert.match(
      heroCard,
      /min-w-0 max-w-\[740px\] xl:flex-1/,
      'hero text column must flex-1 with min-w-0 so it absorbs minor font width deltas'
    );
    assert.match(
      heroCard,
      /flex shrink-0 flex-wrap gap-\[8px\]/,
      'hero CTA group must keep shrink-0 on desktop row'
    );
    assert.equal(
      /[\u2013\u2014]/.test(dealsPageSrc),
      false,
      'deals/page.tsx must not contain em-dashes or en-dashes'
    );
  });

  test('LiveCouponsSection avoids low-contrast text-fg-muted on bg-elevated coupon cards', () => {
    // In light mode, text-fg-muted (#64748b) on bg-elevated (#f1f5f9) is 4.34:1
    // (< 4.5:1 WCAG AA), causing Lighthouse Accessibility 97 on /deals.
    assert.equal(
      couponsSrc.includes('text-fg-muted'),
      false,
      'LiveCouponsSection.tsx must not use text-fg-muted on bg-elevated surfaces'
    );
    assert.ok(
      couponsSrc.includes('text-[12px] text-fg-secondary'),
      'coupon expiry date must use text-fg-secondary for >= 4.5:1 light-mode contrast'
    );
    assert.equal(
      /[\u2013\u2014]/.test(couponsSrc),
      false,
      'LiveCouponsSection.tsx must not contain em-dashes or en-dashes'
    );
  });

  test('LiveCouponsSection SSR renders high-contrast expiry labels across vi, en, and cs', () => {
    for (const [locale, fullMessages] of Object.entries(localeCatalogs)) {
      const messages = pickClientMessages(fullMessages, 'deals');
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LiveCouponsSection, { coupons: sampleCoupons })
        )
      );

      assert.ok(
        html.includes('id="live-coupons"'),
        `${locale}: SSR must render #live-coupons container`
      );
      assert.ok(
        html.includes('31/12/2026'),
        `${locale}: SSR must render coupon expiry date`
      );
      assert.ok(
        html.includes('text-[12px] text-fg-secondary'),
        `${locale}: SSR expiry label must use text-fg-secondary`
      );
      assert.equal(
        html.includes('text-fg-muted'),
        false,
        `${locale}: SSR coupon section must not emit low-contrast text-fg-muted`
      );
    }
  });
});
