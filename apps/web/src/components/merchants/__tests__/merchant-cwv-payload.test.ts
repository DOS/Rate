import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator } from 'next-intl';
import { baitReport as baitReportVi } from '../bait-report-locale-vi';
import { baitReport as baitReportEn } from '../bait-report-locale-en';
import { baitReport as baitReportCs } from '../bait-report-locale-cs';
import { merchantAuditMessages as merchantAuditVi } from '../merchant-audit-locale-vi';
import { merchantAuditMessages as merchantAuditEn } from '../merchant-audit-locale-en';
import { merchantAuditMessages as merchantAuditCs } from '../merchant-audit-locale-cs';
import { MerchantIcon, type MerchantIconName } from '../MerchantIcon';
import { BaitPriceReportDialog } from '../BaitPriceReportModal';
import MerchantBaitReportButton from '../MerchantBaitReportButton';
import {
  createMerchantAuditTranslator,
  readSafeOwnProp,
} from '../merchant-audit-export';
import MerchantShareAuditButton, {
  buildMerchantAuditMarkdown,
  MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER,
  resolvePreRenderedMerchantAuditMarkdown,
  type MerchantShareAuditLabelsTuple,
} from '../MerchantShareAuditButton';

const WEB_ROOT = resolve(import.meta.dirname, '../../../..');

function readLocaleJson(locale: 'vi' | 'en' | 'cs'): {
  baitReport: Record<string, string>;
  merchants: Record<string, string>;
} {
  return JSON.parse(
    readFileSync(resolve(WEB_ROOT, `locales/${locale}.json`), 'utf8')
  ) as {
    baitReport: Record<string, string>;
    merchants: Record<string, string>;
  };
}

function pickKeys(
  source: Record<string, string>,
  keys: readonly string[]
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    out[key] = source[key] ?? '';
  }
  return out;
}

describe('Merchant Detail CWV HTML payload guards (DOS/Rate#3741)', () => {
  it('keeps lean bait-report and merchant-audit locale modules in exact parity with locales/*.json', () => {
    assert.deepEqual(baitReportVi, readLocaleJson('vi').baitReport);
    assert.deepEqual(baitReportEn, readLocaleJson('en').baitReport);
    assert.deepEqual(baitReportCs, readLocaleJson('cs').baitReport);

    const auditKeys = Object.keys(merchantAuditVi);
    assert.deepEqual(
      merchantAuditVi,
      pickKeys(readLocaleJson('vi').merchants, auditKeys)
    );
    assert.deepEqual(
      merchantAuditEn,
      pickKeys(readLocaleJson('en').merchants, auditKeys)
    );
    assert.deepEqual(
      merchantAuditCs,
      pickKeys(readLocaleJson('cs').merchants, auditKeys)
    );
  });

  it('matches next-intl createTranslator output byte-for-byte across vi, en, and cs plural counts', () => {
    const localeMaps = {
      vi: merchantAuditVi,
      en: merchantAuditEn,
      cs: merchantAuditCs,
    } as const;
    const sampleCounts = [0, 1, 2, 3, 4, 5, 11, 42, 1234] as const;

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const leanTranslator = createMerchantAuditTranslator(
        locale,
        localeMaps[locale]
      );
      const intlTranslator = createTranslator({
        locale,
        messages: {
          merchants: localeMaps[locale] as Record<string, string>,
        },
        namespace: 'merchants',
      });

      for (const count of sampleCounts) {
        const props = {
          merchantName: 'Alpha Mobile',
          platform: 'shopee',
          platformShopId: 'alpha-1',
          isOfficial: count % 2 === 0,
          trustScore: count === 0 ? null : 88,
          trustLevelLabel: 'High trust',
          dosafeRiskScore: count === 0 ? null : 5,
          reviewSeedingRiskScore: count === 0 ? null : 10,
          authenticReviews: count,
          totalReviews: count * 2,
          flaggedReviews: count,
          productCount: count,
          genuineDealCount: count,
          fakeSaleTrapCount: count,
        };
        const expected = buildMerchantAuditMarkdown(
          props,
          (key, values) => intlTranslator(key, values),
          'https://rate.vn/merchants/alpha-1'
        );
        const actual = buildMerchantAuditMarkdown(
          props,
          leanTranslator,
          'https://rate.vn/merchants/alpha-1'
        );
        assert.equal(
          actual,
          expected,
          `locale=${locale} count=${count}: lean audit translator must match next-intl`
        );
      }
    }
  });

  it('renders BaitPriceReportDialog with direct messages without NextIntlClientProvider', () => {
    const html = renderToStaticMarkup(
      React.createElement(BaitPriceReportDialog, {
        merchantId: 'shop-1',
        merchantName: 'Alpha Mobile',
        messages: baitReportEn,
        onClose: () => {},
      })
    );
    assert.match(html, /data-testid="bait-report-modal"/);
    assert.ok(html.includes(baitReportEn.baitReportModalTitle));
    assert.ok(html.includes(baitReportEn.baitReportSubmit));
  });

  it('renders all MerchantIcon variants as CSS-masked spans with aria-hidden="true"', () => {
    const names: readonly MerchantIconName[] = [
      'shield',
      'box',
      'arrowDown',
      'alert',
    ];
    for (const name of names) {
      const html = renderToStaticMarkup(
        React.createElement(MerchantIcon, { name })
      );
      assert.match(html, /^<span\b/);
      assert.match(html, /\baria-hidden="true"/);
      assert.ok(
        html.includes(`data-i="${name}"`),
        `MerchantIcon(${name}) must expose data-i="${name}"`
      );
      assert.ok(
        !html.includes('<svg'),
        `MerchantIcon(${name}) must use CSS mask instead of inline SVG`
      );
      assert.ok(
        html.length < 120,
        `MerchantIcon(${name}) must stay compact (<120 bytes), got ${html.length}`
      );
    }
  });

  it('renders MerchantShareAuditButton with lean locale + labels props without NextIntlClientProvider', () => {
    const labels: MerchantShareAuditLabelsTuple = [
      'Copy Markdown audit',
      'Copy Markdown',
      'Copied Markdown',
      'Copy URL',
      'Copy link',
      'Copied link',
    ];
    const template = buildMerchantAuditMarkdown(
      {
        merchantName: 'Alpha Mobile',
        platform: 'shopee',
        platformShopId: 'alpha-1',
        isOfficial: true,
        trustScore: 88,
        trustLevelLabel: 'High trust',
        dosafeRiskScore: 5,
        reviewSeedingRiskScore: 10,
        authenticReviews: 90,
        totalReviews: 100,
        flaggedReviews: 10,
        productCount: 42,
        genuineDealCount: 3,
        fakeSaleTrapCount: 0,
      },
      (key, values) =>
        `${key}:${values ? Object.values(values).join('|') : ''}`,
      MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER
    );

    const html = renderToStaticMarkup(
      React.createElement(MerchantShareAuditButton, {
        merchantName: 'Alpha Mobile',
        platform: 'shopee',
        platformShopId: 'alpha-1',
        isOfficial: true,
        trustScore: 88,
        trustLevelLabel: 'High trust',
        dosafeRiskScore: 5,
        reviewSeedingRiskScore: 10,
        authenticReviews: 90,
        totalReviews: 100,
        flaggedReviews: 10,
        productCount: 42,
        locale: 'en',
        labels,
      })
    );

    assert.match(html, /Copy Markdown/);
    assert.match(html, /Copy link/);
    assert.match(html, /data-testid="merchant-export-csv-btn"/);
    assert.match(html, /data-testid="merchant-export-json-btn"/);

    const resolved = resolvePreRenderedMerchantAuditMarkdown(
      template,
      'https://rate.vn/merchants/alpha-1'
    );
    assert.ok(
      !resolved.includes(MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER),
      'placeholder must be substituted with runtime URL'
    );
    assert.equal(
      resolved.split('\n').at(-1),
      'mdUrlLine:https://rate.vn/merchants/alpha-1',
      'resolved markdown must include sanitized runtime URL on mdUrlLine'
    );

    const withDollarToken = resolvePreRenderedMerchantAuditMarkdown(
      template,
      'https://rate.vn/merchants/shop-$&-1'
    );
    assert.equal(
      withDollarToken.split('\n').at(-1),
      'mdUrlLine:https://rate.vn/merchants/shop-$&-1',
      'replacement must not interpret $& as regex replacement pattern'
    );

    const rejected = resolvePreRenderedMerchantAuditMarkdown(
      template,
      'javascript:alert(1)'
    );
    assert.equal(
      rejected.split('\n').at(-1),
      'mdUrlLine:https://rate.vn/merchants',
      'unsafe runtime URLs must fall back to canonical merchants URL'
    );
  });

  it('guards resolvePreRenderedMerchantAuditMarkdown against sentinel collision and non-string input', () => {
    assert.equal(
      resolvePreRenderedMerchantAuditMarkdown(
        null as unknown as string,
        'https://rate.vn/merchants/alpha-1'
      ),
      ''
    );

    const spoofedTemplate = buildMerchantAuditMarkdown(
      {
        merchantName: `Shop ${MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER} Mall`,
        platform: 'shopee',
        platformShopId: 'alpha-1',
        isOfficial: true,
        trustScore: 80,
        trustLevelLabel: 'High trust',
        dosafeRiskScore: 0,
        reviewSeedingRiskScore: 0,
        authenticReviews: 10,
        totalReviews: 10,
        flaggedReviews: 0,
        productCount: 5,
      },
      (key, values) =>
        `${key}:${values ? Object.values(values).join('|') : ''}`,
      MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER
    );

    const resolved = resolvePreRenderedMerchantAuditMarkdown(
      spoofedTemplate,
      'https://rate.vn/merchants/real-id'
    );
    const lines = resolved.split('\n');
    assert.ok(
      lines[0]?.includes(MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER),
      'merchant heading must not be rewritten by URL placeholder substitution'
    );
    assert.equal(
      lines[lines.length - 1],
      'mdUrlLine:https://rate.vn/merchants/real-id',
      'trailing mdUrlLine must receive the runtime profile URL'
    );

    assert.equal(readSafeOwnProp({ ok: 1 }, 'ok'), 1);
    assert.equal(readSafeOwnProp({ constructor: 1 }, 'constructor'), undefined);
    assert.equal(readSafeOwnProp({ prototype: 1 }, 'prototype'), undefined);
    assert.equal(readSafeOwnProp({}, '__proto__'), undefined);
  });

  it('renders MerchantBaitReportButton without NextIntlClientProvider and omits dialog markup initially', () => {
    const html = renderToStaticMarkup(
      React.createElement(MerchantBaitReportButton, {
        merchantId: 'shop-1',
        merchantName: 'Alpha Mobile',
        buttonLabel: 'Report bait price / OOS',
        locale: 'en',
      })
    );

    assert.match(html, /data-testid="merchant-report-bait-btn"/);
    assert.match(html, /Report bait price \/ OOS/);
    assert.ok(
      !html.includes('<dialog'),
      'modal dialog markup must stay out of initial SSR HTML'
    );
  });

  it('guards createMerchantAuditTranslator against non-finite counts, fractional cs plurals, malformed braces, and prototype keys', () => {
    const csFn = createMerchantAuditTranslator('cs', merchantAuditCs);
    assert.equal(
      csFn('mdProductsLine', { count: 'Infinity' }),
      '- **Sledované standardizované modely:** 0 modelů'
    );
    assert.equal(
      csFn('mdProductsLine', { count: 2.5 }),
      '- **Sledované standardizované modely:** 2,5 modelů'
    );
    const edgeFn = createMerchantAuditTranslator('en', {
      mdHeading: '{name} {count, plural, __proto__ {bad} other {# ok}}',
      mdUrlLine: '{count, plural, other {unclosed',
      mdProductsLine: '{count, plural, other {unclosed}}',
    });
    assert.equal(
      edgeFn('mdHeading', { name: 'Shop {count}', count: 3 }),
      'Shop {count} 3 ok'
    );
    assert.equal(
      edgeFn('mdUrlLine', { count: 2 }),
      '{count, plural, other {unclosed'
    );
    assert.equal(edgeFn('mdProductsLine', { count: 2 }), 'unclosed');
    const missingCloseFn = createMerchantAuditTranslator('en', {
      mdProductsLine: '{count, plural, other {a {b}}}',
    });
    assert.equal(missingCloseFn('mdProductsLine', { count: 2 }), 'a {b}');
  });

  it('keeps ClientMessages, AnalyzerText, bulky react-icons/bs glyphs, Link, and preRenderedMarkdown out of merchants/[id]/page.tsx', () => {
    const pageSrc = readFileSync(
      resolve(WEB_ROOT, 'src/app/[locale]/merchants/[id]/page.tsx'),
      'utf8'
    );

    assert.ok(
      !pageSrc.includes('ClientMessages'),
      'merchants/[id]/page.tsx must not mount a duplicate ClientMessages provider'
    );
    assert.doesNotMatch(
      pageSrc,
      /(?:\bAnalyzerText\b|\/AnalyzerText\b)/,
      'merchants/[id]/page.tsx must render review analyzer reasons on the server'
    );
    assert.ok(
      !pageSrc.includes('BsShieldCheck') &&
        !pageSrc.includes('BsBoxSeam') &&
        !pageSrc.includes('BsCheckCircleFill') &&
        !pageSrc.includes('BsArrowDownCircle') &&
        !pageSrc.includes('BsExclamationTriangle'),
      'merchants/[id]/page.tsx must use compact MerchantIcon / SpriteIcon instead of bulky react-icons/bs glyphs'
    );
    assert.ok(
      !pageSrc.includes("from '@/lib/navigation'"),
      'merchants/[id]/page.tsx must avoid client Link wrappers on cookie-only internal routes'
    );
    assert.ok(
      pageSrc.includes('MerchantBaitReportButton'),
      'merchants/[id]/page.tsx must use the lazy MerchantBaitReportButton'
    );
    assert.ok(
      !pageSrc.includes('preRenderedMarkdown='),
      'merchants/[id]/page.tsx must load Markdown audit locale strings lazily instead of serializing preRenderedMarkdown in SSR'
    );
    assert.ok(
      pageSrc.includes('labels={shareAuditLabels}'),
      'merchants/[id]/page.tsx must pass shareAuditLabels to MerchantShareAuditButton'
    );
    assert.doesNotMatch(
      pageSrc,
      /className=\{styles\.imgFb\}[^>]*>[\s\S]{0,160}<BsBoxSeam/,
      'listing image fallback must use CSS-only placeholder instead of repeated inline SVG'
    );
    assert.ok(
      pageSrc.includes("scamTone === 'bad' ? 'bg-status-bad-bg' : undefined"),
      'merchant-scam-badge must retain bg-status-bad-bg class on bad DOSafe tone for E2E parity'
    );

    const cssSrc = readFileSync(
      resolve(
        WEB_ROOT,
        'src/app/[locale]/merchants/[id]/merchant-profile.module.css'
      ),
      'utf8'
    );
    assert.ok(
      cssSrc.includes('@media (forced-colors: active)'),
      'CSS-masked MerchantIcon must preserve forced-colors rendering'
    );
    assert.ok(
      !cssSrc.includes('--rate-accent-primary'),
      'merchant-profile.module.css must use defined --rate-focus-ring instead of --rate-accent-primary'
    );
  });

  it('forbids em-dashes and en-dashes across all new merchant CWV modules', () => {
    const files = [
      'src/app/[locale]/merchants/[id]/page.tsx',
      'src/app/[locale]/merchants/[id]/merchant-profile.module.css',
      'src/components/merchants/MerchantIcon.tsx',
      'src/components/merchants/merchant-audit-export.ts',
      'src/components/merchants/merchant-audit-locale-vi.ts',
      'src/components/merchants/merchant-audit-locale-en.ts',
      'src/components/merchants/merchant-audit-locale-cs.ts',
      'src/components/merchants/MerchantShareAuditButton.tsx',
      'src/components/merchants/MerchantBaitReportButton.tsx',
      'src/components/merchants/BaitPriceReportDialogLoader.tsx',
      'src/components/merchants/bait-report-locale-vi.ts',
      'src/components/merchants/bait-report-locale-en.ts',
      'src/components/merchants/bait-report-locale-cs.ts',
    ];
    for (const relPath of files) {
      const content = readFileSync(resolve(WEB_ROOT, relPath), 'utf8');
      assert.ok(
        !/[\u2013\u2014]/.test(content),
        `${relPath} must not contain em-dashes or en-dashes`
      );
    }
  });
});
