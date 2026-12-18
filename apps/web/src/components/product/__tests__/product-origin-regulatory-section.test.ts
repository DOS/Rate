import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { CLIENT_MESSAGE_SCOPES } from '@/lib/client-messages';
import { EMPTY_PRODUCT_ORIGIN_PROFILE } from '@/lib/product-origin-profile';
import ProductOriginRegulatorySection from '../ProductOriginRegulatorySection';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(TEST_DIR, '../ProductOriginRegulatorySection.tsx');

const FORBIDDEN_HEADING_JARGON = [
  'jreviews',
  'dual-rating',
  '#2',
  'tco',
  'bàn cân',
  'kiểm định',
  'audit',
  'komise',
] as const;

function makeTranslator(dict: Record<string, string>) {
  return (key: string): string => {
    const val = dict[key];
    assert.ok(typeof val === 'string', `Missing productOrigin key: ${key}`);
    return val;
  };
}

describe('ProductOriginRegulatorySection (DOS/Rate#4334)', () => {
  it('stays a pure Server Component with zero client bundle weight or banned syntax', () => {
    const src = readFileSync(COMPONENT_PATH, 'utf8');
    assert.equal(src.includes("'use client'"), false);
    assert.equal(src.includes('"use client"'), false);
    assert.equal(src.includes('\u2014'), false, 'must not contain em-dash');
    assert.equal(src.includes('\u2013'), false, 'must not contain en-dash');
    assert.equal(src.includes('text-fg-muted!'), false);
    assert.equal(src.includes('/10'), false);

    // productOrigin namespace must stay server-only (not shipped in client message scopes)
    const allScopes = Object.values(CLIENT_MESSAGE_SCOPES).flat();
    assert.equal(
      allScopes.some((entry) => entry.startsWith('productOrigin')),
      false,
      'productOrigin must stay server-only and off client message payloads'
    );
  });

  it('maintains 1-to-1 vi/en locale parity with zero dashes, /10, or forbidden jargon', () => {
    const viOrigin = viMessages.productOrigin as Record<string, string>;
    const enOrigin = enMessages.productOrigin as Record<string, string>;
    assert.deepEqual(
      Object.keys(viOrigin).sort(),
      Object.keys(enOrigin).sort(),
      'vi.json and en.json productOrigin keys must match exactly'
    );

    for (const [locale, dict] of [
      ['vi', viOrigin],
      ['en', enOrigin],
    ] as const) {
      for (const [key, value] of Object.entries(dict)) {
        assert.equal(
          value.includes('\u2014') || value.includes('\u2013'),
          false,
          `${locale}.productOrigin.${key} must not contain em/en-dash`
        );
        assert.equal(
          /\/\s*10\b|thang 10/i.test(value),
          false,
          `${locale}.productOrigin.${key} must not mention /10`
        );
        for (const term of FORBIDDEN_HEADING_JARGON) {
          assert.equal(
            value.toLowerCase().includes(term),
            false,
            `${locale}.productOrigin.${key} must not contain jargon "${term}"`
          );
        }
      }
    }
  });

  it('renders category-aware day-1 VN checklist card when DB rows are empty', () => {
    const tVi = makeTranslator(
      viMessages.productOrigin as Record<string, string>
    );
    const tEn = makeTranslator(
      enMessages.productOrigin as Record<string, string>
    );

    const smartphoneHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
        categorySlug: 'smartphones',
        t: tVi,
      })
    );
    assert.ok(smartphoneHtml.includes('data-state="checklist"'));
    assert.ok(smartphoneHtml.includes('data-guide-profile="electronics"'));
    assert.ok(smartphoneHtml.includes('href="/inspect?tab=origin"'));
    assert.ok(smartphoneHtml.includes('https://vnta.gov.vn'));
    assert.ok(smartphoneHtml.includes('CR / ICT'));

    const supplementsHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
        categorySlug: 'supplements',
        t: tEn,
      })
    );
    assert.ok(supplementsHtml.includes('data-guide-profile="supplements"'));
    assert.ok(supplementsHtml.includes('https://nghidinh15.vfa.gov.vn'));
    assert.ok(supplementsHtml.includes('DKSP'));

    const cosmeticsHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
        categorySlug: 'cosmetics',
        t: tVi,
      })
    );
    assert.ok(cosmeticsHtml.includes('data-guide-profile="cosmetics"'));
    assert.ok(cosmeticsHtml.includes('https://dichvucong.dav.gov.vn'));
    assert.ok(cosmeticsHtml.includes('CBMP'));
  });

  it('renders SKU identifiers and VN regulatory certifications distinctly when DB rows exist', () => {
    const tVi = makeTranslator(
      viMessages.productOrigin as Record<string, string>
    );
    const html = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [
            {
              id: '10000000-0000-4000-8000-000000000001',
              masterProductId: '22222222-2222-4222-8222-222222222221',
              itemId: null,
              identifierType: 'ean13',
              identifierValue: '8934563138165',
              normalizedValue: '8934563138165',
              marketCode: 'VN/A',
              gs1PrefixCountry: 'VN',
              countryOfOrigin: 'CN',
              authorizedDistributor: 'Apple Vietnam LLC',
              provenance: 'brand_official',
              sourceUrl: 'https://www.apple.com/vn/',
              verifiedAt: '2026-12-18T00:00:00Z',
            },
          ],
          certifications: [
            {
              id: '20000000-0000-4000-8000-000000000001',
              masterProductId: '22222222-2222-4222-8222-222222222221',
              itemId: null,
              certType: 'vn_cr_ict',
              certNumber: 'A0123456789',
              issuingAuthority: 'Cục Viễn thông (Bộ TT&TT)',
              holderName: 'Apple Vietnam LLC',
              holderBusinessId: null,
              issuedAt: '2026-09-10',
              expiresAt: '2029-09-10',
              vietnameseSubLabelRequired: true,
              officialLookupUrl: 'https://vnta.gov.vn/lookup',
              verificationStatus: 'authority_matched',
              provenance: 'regulatory_registry',
              notes: null,
            },
          ],
        },
        categorySlug: 'smartphones',
        t: tVi,
      })
    );

    assert.ok(html.includes('data-state="populated"'));
    assert.ok(html.includes('8934563138165'));
    assert.ok(html.includes('VN/A'));
    assert.ok(html.includes('Nơi sản xuất trên bao bì'));
    assert.ok(html.includes('Quốc gia đăng ký đầu mã GS1'));
    assert.ok(html.includes('Apple Vietnam LLC'));
    assert.ok(html.includes('A0123456789'));
    assert.ok(html.includes('Bắt buộc tem phụ tiếng Việt'));
    assert.ok(html.includes('https://vnta.gov.vn/lookup'));
    assert.ok(html.includes('rel="noopener noreferrer nofollow"'));
    assert.ok(html.includes('href="/inspect?tab=origin"'));
  });
});
