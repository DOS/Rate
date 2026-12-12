import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { baitReport as baitReportVi } from '../bait-report-locale-vi';
import { baitReport as baitReportEn } from '../bait-report-locale-en';
import { baitReport as baitReportCs } from '../bait-report-locale-cs';
import MerchantBaitReportButton from '../MerchantBaitReportButton';
import { readSafeOwnProp } from '../merchant-audit-export';
import MerchantShareAuditButton, {
  buildMerchantAuditMarkdown,
  MERCHANT_AUDIT_PROFILE_URL_PLACEHOLDER,
  resolvePreRenderedMerchantAuditMarkdown,
  type MerchantShareAuditLabelsTuple,
} from '../MerchantShareAuditButton';

const WEB_ROOT = resolve(import.meta.dirname, '../../../..');

function readLocaleJson(locale: 'vi' | 'en' | 'cs'): {
  baitReport: Record<string, string>;
} {
  return JSON.parse(
    readFileSync(resolve(WEB_ROOT, `locales/${locale}.json`), 'utf8')
  ) as { baitReport: Record<string, string> };
}

describe('Merchant Detail CWV HTML payload guards (DOS/Rate#3741)', () => {
  it('keeps lean bait-report locale modules in exact parity with locales/*.json', () => {
    assert.deepEqual(baitReportVi, readLocaleJson('vi').baitReport);
    assert.deepEqual(baitReportEn, readLocaleJson('en').baitReport);
    assert.deepEqual(baitReportCs, readLocaleJson('cs').baitReport);
  });

  it('renders MerchantShareAuditButton with pre-rendered props without NextIntlClientProvider', () => {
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
        labels,
        preRenderedMarkdown: template,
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
    assert.ok(
      resolved.includes('https://rate.vn/merchants/alpha-1'),
      'resolved markdown must include sanitized runtime URL'
    );

    const withDollarToken = resolvePreRenderedMerchantAuditMarkdown(
      template,
      'https://rate.vn/merchants/shop-$&-1'
    );
    assert.ok(
      withDollarToken.includes('https://rate.vn/merchants/shop-$&-1'),
      'replacement must not interpret $& as regex replacement pattern'
    );

    const rejected = resolvePreRenderedMerchantAuditMarkdown(
      template,
      'javascript:alert(1)'
    );
    assert.ok(
      rejected.includes('https://rate.vn/merchants'),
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

  it('keeps ClientMessages, AnalyzerText, and inline listing fallback SVG out of merchants/[id]/page.tsx', () => {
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
      pageSrc.includes('MerchantBaitReportButton'),
      'merchants/[id]/page.tsx must use the lazy MerchantBaitReportButton'
    );
    assert.ok(
      pageSrc.includes('preRenderedMarkdown={preRenderedAuditMarkdown}'),
      'merchants/[id]/page.tsx must pass preRenderedMarkdown to MerchantShareAuditButton'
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
  });

  it('forbids em-dashes and en-dashes across all new merchant CWV modules', () => {
    const files = [
      'src/app/[locale]/merchants/[id]/page.tsx',
      'src/app/[locale]/merchants/[id]/merchant-profile.module.css',
      'src/components/merchants/merchant-audit-export.ts',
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
