import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import { pickClientMessages } from '@/lib/client-messages';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import { isOriginCodeCandidate } from '@/lib/origin-code-verify';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const deepInspectPath = join(
  webSrcDir,
  'components',
  'inspect',
  'DeepInspectWorkspace.tsx'
);
const inspectPagePath = join(
  webSrcDir,
  'app',
  '[locale]',
  'inspect',
  'page.tsx'
);

function stubCssExtension(): () => void {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  const hadCss = Boolean(extMap?.['.css']);
  if (extMap && !hadCss) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
  return () => {
    if (extMap && !hadCss) {
      delete extMap['.css'];
    }
  };
}

describe('/inspect IMEI share/export privacy & SSR skip guards (DOS/Rate#4331)', () => {
  test('sanitizePublicInspectQuery and buildInspectShareUrl never leak IMEI or IMEISV into share URLs', async () => {
    const restore = stubCssExtension();
    try {
      const {
        buildInspectHistoryHref,
        buildInspectShareUrl,
        sanitizePublicInspectQuery,
      } = await import('../DeepInspectWorkspace');

      const sensitiveInputs = [
        '490154203237518',
        '49-015420-323751-8',
        'IMEI: 490154203237518',
        '4901542032375101',
        'IMEISV: 4901542032375101',
      ];

      for (const secret of sensitiveInputs) {
        assert.equal(sanitizePublicInspectQuery(secret), '');
        assert.equal(
          buildInspectShareUrl('https://rate.vn', secret),
          'https://rate.vn/inspect'
        );
        assert.equal(
          buildInspectShareUrl('https://rate.vn', secret, secret),
          'https://rate.vn/inspect'
        );
        assert.equal(
          buildInspectShareUrl(
            'https://rate.vn',
            secret,
            'https://shopee.vn/item-i.1.2'
          ),
          'https://rate.vn/inspect?q=https%3A%2F%2Fshopee.vn%2Fitem-i.1.2'
        );
        assert.equal(buildInspectHistoryHref(secret), '/inspect');
      }

      // Public URLs, product names, and retail barcodes remain shareable.
      assert.equal(
        buildInspectShareUrl('https://rate.vn/', 'https://shopee.vn/item-1'),
        'https://rate.vn/inspect?q=https%3A%2F%2Fshopee.vn%2Fitem-1'
      );
      assert.equal(
        buildInspectShareUrl('https://rate.vn', '8934588012112'),
        'https://rate.vn/inspect?q=8934588012112'
      );
      assert.equal(
        buildInspectShareUrl('https://rate.vn', ''),
        'https://rate.vn/inspect'
      );
    } finally {
      restore();
    }
  });

  test('buildInspectAuditMarkdown redacts sensitive IMEI/IMEISV from both query line and share link', async () => {
    const restore = stubCssExtension();
    try {
      const { buildInspectAuditMarkdown } =
        await import('../DeepInspectWorkspace');

      const baseParams = {
        origin: 'https://rate.vn',
        locale: 'en',
        t: (key: string) => key,
        tVerdict: (key: string) => key,
        tOffers: (key: string) => key,
        master: null,
        masterUserRating: 0,
        masterExpertRating10: null,
        radarSignal: EMPTY_RADAR_SIGNAL,
        offerImplausiblyLow: false,
        matchedOfferUnavailable: false,
        discount: null,
        verdictPrices: {
          currentPriceVnd: 0,
          claimedOriginalVnd: 0,
          historicalLowVnd: 0,
          historicalHighVnd: 0,
        },
        merchant: null,
        safeMerchantTrust: null,
        dosafeDisplay: null,
        reviewRiskDisplay: null,
      };

      const sensitiveCases = [
        '490154203237518',
        '49-015420-323751-8',
        'IMEI: 490154203237518',
        '4901542032375101',
      ];

      for (const secret of sensitiveCases) {
        const md = buildInspectAuditMarkdown({
          ...baseParams,
          queryInput: secret,
        });
        assert.equal(
          md.includes('490154203237518'),
          false,
          `Markdown must not contain raw IMEI for ${secret}`
        );
        assert.equal(
          md.includes('4901542032375101'),
          false,
          `Markdown must not contain raw IMEISV for ${secret}`
        );
        assert.equal(
          md.includes('49-015420-323751-8'),
          false,
          `Markdown must not contain formatted IMEI for ${secret}`
        );
        assert.equal(
          md.includes('/inspect?q='),
          false,
          `Markdown share link must not include ?q= for ${secret}`
        );
        assert.ok(
          md.includes('- **mdLink:** https://rate.vn/inspect'),
          'Markdown must fall back to canonical /inspect link'
        );
        assert.equal(
          md.includes('- **mdQuery:**'),
          false,
          'Markdown must omit query line when input is sensitive'
        );
      }

      const publicMd = buildInspectAuditMarkdown({
        ...baseParams,
        queryInput: 'https://shopee.vn/item-1',
      });
      assert.ok(publicMd.includes('- **mdQuery:** `https://shopee.vn/item-1`'));
      assert.ok(
        publicMd.includes(
          '- **mdLink:** https://rate.vn/inspect?q=https%3A%2F%2Fshopee.vn%2Fitem-1'
        )
      );
    } finally {
      restore();
    }
  });

  test('DeepInspectWorkspace clears queryInput on sensitive IMEI route and routes all share/export paths through privacy guards', () => {
    const src = readFileSync(deepInspectPath, 'utf8');

    const formSubmitIdx = src.indexOf('const handleFormSubmit');
    const inspectFromOriginIdx = src.indexOf('const handleInspectFromOrigin');
    const selectSampleIdx = src.indexOf('const handleSelectSample');
    assert.ok(formSubmitIdx !== -1 && inspectFromOriginIdx !== -1);

    const formSubmitSlice = src.slice(formSubmitIdx, inspectFromOriginIdx);
    assert.match(
      formSubmitSlice,
      /if\s*\(\s*isSensitiveSerialOrImei\(clean\)\s*\)\s*\{\s*setQueryInput\(''\);/
    );

    const inspectFromOriginSlice = src.slice(
      inspectFromOriginIdx,
      selectSampleIdx
    );
    assert.match(
      inspectFromOriginSlice,
      /if\s*\(\s*isSensitiveSerialOrImei\(clean\)\s*\)\s*\{\s*setQueryInput\(''\);/
    );

    const copyLinkIdx = src.indexOf('const handleCopyReportLink');
    const copyLinkEndIdx = src.indexOf(
      'const master = result?.masterProduct',
      copyLinkIdx
    );
    assert.ok(copyLinkIdx !== -1 && copyLinkEndIdx > copyLinkIdx);
    const copyLinkSlice = src.slice(copyLinkIdx, copyLinkEndIdx);
    assert.match(copyLinkSlice, /buildInspectShareUrl\(/);
    assert.doesNotMatch(copyLinkSlice, /\/inspect\?q=\$\{encodeURIComponent/);
  });

  test('DeepInspectSsrFacade never echoes sensitive IMEI/IMEISV into server-rendered HTML', async () => {
    const restore = stubCssExtension();
    try {
      const { default: DeepInspectSsrFacade } =
        await import('../DeepInspectSsrFacade');
      const IntlProvider = NextIntlClientProvider as React.ComponentType<{
        readonly locale: string;
        readonly messages: Record<string, unknown>;
        readonly timeZone: string;
        readonly children?: React.ReactNode;
      }>;
      const inspectMessages = pickClientMessages(
        enMessages as unknown as Record<string, unknown>,
        'inspect'
      );

      for (const secret of [
        '490154203237518',
        'IMEI: 490154203237518',
        '4901542032375101',
      ]) {
        const html = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            {
              locale: 'en',
              messages: inspectMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(DeepInspectSsrFacade, {
              initialQuery: secret,
              initialInspection: null,
              locale: 'en',
            })
          )
        );
        assert.equal(
          html.includes('490154203237518'),
          false,
          `SSR facade HTML must not echo IMEI for ${secret}`
        );
        assert.equal(
          html.includes('4901542032375101'),
          false,
          `SSR facade HTML must not echo IMEISV for ${secret}`
        );
      }
    } finally {
      restore();
    }
  });

  test('inspect/page.tsx uses isOriginCodeCandidate for skipServerLookup so barcodes and non-URL QR payloads skip SSR lookup', () => {
    const pageSrc = readFileSync(inspectPagePath, 'utf8');
    assert.match(
      pageSrc,
      /import\s*\{\s*isOriginCodeCandidate\s*\}\s*from\s*'@\/lib\/origin-code-verify'/
    );
    assert.match(
      pageSrc,
      /const\s+skipServerLookup\s*=\s*isOriginCodeCandidate\(initialQuery\);/
    );
    assert.doesNotMatch(
      pageSrc,
      /const\s+skipServerLookup\s*=\s*isSensitiveSerialOrImei\(initialQuery\);/
    );

    // Verify the predicate itself skips barcodes, IMEIs, and non-URL QR payloads
    // while still allowing SSR lookups for empty queries, product names, and URLs.
    const shouldSkip = [
      '89345887', // EAN-8
      '036000291452', // UPC-A
      '8934588012112', // EAN-13
      '490154203237518', // IMEI
      '4901542032375101', // IMEISV
      'IMEI: 490154203237518',
      'WIFI:T:WPA;S:RateGuest;P:secret;;',
      'BEGIN:VCARD\nVERSION:3.0\nFN:Rate\nEND:VCARD',
      'GEO:10.7769,106.7009',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
    ];
    for (const q of shouldSkip) {
      assert.equal(
        isOriginCodeCandidate(q),
        true,
        `expected SSR lookup skip for ${q}`
      );
    }

    const shouldLookup = [
      '',
      'iPhone 16 Pro Max',
      'https://shopee.vn/item-i.123.456',
      'https://tiki.vn/sony-wh-1000xm5-p123.html',
    ];
    for (const q of shouldLookup) {
      assert.equal(
        isOriginCodeCandidate(q),
        false,
        `expected SSR lookup to run for ${q || '<empty>'}`
      );
    }
  });
});
