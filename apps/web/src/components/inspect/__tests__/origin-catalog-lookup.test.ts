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
import { pickClientMessages } from '@/lib/client-messages';
import { verifyOriginCode } from '@/lib/origin-code-verify';
import { parseGs1DigitalLink } from '@/lib/origin-gs1-digital-link';
import OriginCatalogMatchCard from '../OriginCatalogMatchCard';
import OriginCodeVerifierPanel from '../OriginCodeVerifierPanel';
import {
  buildOriginLookupApiUrl,
  extractCatalogLookupGtin,
  fetchOriginCatalogLookup,
  parseOriginLookupPayload,
  parseStandaloneGtin14,
  type OriginCatalogLookupOutcome,
} from '../origin-catalog-lookup';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const INSPECT_DIR = join(TEST_DIR, '..');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const RAW_MESSAGES = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

function renderMatchCard(
  locale: 'vi' | 'en',
  outcome: OriginCatalogLookupOutcome
): string {
  const messages = pickClientMessages(RAW_MESSAGES[locale], 'inspect');
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(OriginCatalogMatchCard, {
        outcome,
        locale,
        quickSearchName: '',
        onQuickSearchNameChange: () => {},
        onQuickSearchSubmit: () => {},
      })
    )
  );
}

function renderPanel(locale: 'vi' | 'en', rawCode: string): string {
  const messages = pickClientMessages(RAW_MESSAGES[locale], 'inspect');
  const verification = verifyOriginCode(rawCode);
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(OriginCodeVerifierPanel, {
        verification,
        locale,
        onInspectUrl: () => {},
      })
    )
  );
}

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('origin-catalog-lookup privacy gate & GTIN extraction (DOS/Rate#4342)', () => {
  it('allows valid EAN-8, UPC-A, EAN-13, and direct GTIN-14 retail barcodes', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['89345887', '89345887'],
      ['036000291452', '036000291452'],
      ['8934588012112', '8934588012112'],
      ['893 4588 01211 2', '8934588012112'],
      ['08934588012112', '08934588012112'],
      ['18934588012119', '18934588012119'],
      ['1 893 4588 01211 9', '18934588012119'],
    ];

    for (const [raw, expectedGtin] of cases) {
      const verification = verifyOriginCode(raw);
      const gtin = extractCatalogLookupGtin(verification, null);
      assert.equal(gtin, expectedGtin, `expected ${expectedGtin} for ${raw}`);
      assert.equal(
        buildOriginLookupApiUrl(gtin!),
        `/api/v1/rate/origin-lookup?code=${expectedGtin}`
      );
    }

    const gtin14 = parseStandaloneGtin14('1 893 4588 01211 9');
    assert.ok(gtin14);
    assert.equal(gtin14.normalizedCode, '18934588012119');
    assert.equal(gtin14.formattedCode, '1 893 4588 01211 9');
    assert.equal(gtin14.gs1Prefix?.countryCode, 'VN');
  });

  it('extracts ONLY AI 01 GTIN from GS1 Digital Link QR and strips AI 21 serial & query tokens', async () => {
    const rawSerial = 'SN998877';
    const gs1Url = `https://example.com/01/08934588012112/10/LOT2026A/11/250601/17/290630/21/${rawSerial}?token=secret123#frag`;
    const verification = verifyOriginCode(gs1Url);
    assert.ok(verification && verification.kind === 'qr_url');
    const gs1 = parseGs1DigitalLink(verification.normalizedUrl);
    assert.ok(gs1 && gs1.hasSerial);

    const gtin = extractCatalogLookupGtin(verification, gs1);
    assert.equal(gtin, '8934588012112');

    const requestedUrls: string[] = [];
    const outcome = await fetchOriginCatalogLookup(gtin!, {
      fetchImpl: (async (input: RequestInfo | URL) => {
        requestedUrls.push(String(input));
        return jsonRes(200, {
          ok: true,
          data: {
            matched: false,
            schemaReady: true,
            gtin: '8934588012112',
            gtinKind: 'ean13',
            match: null,
          },
        });
      }) as typeof fetch,
    });

    assert.deepEqual(requestedUrls, [
      '/api/v1/rate/origin-lookup?code=8934588012112',
    ]);
    assert.equal(requestedUrls[0]!.includes(rawSerial), false);
    assert.equal(requestedUrls[0]!.includes('LOT2026A'), false);
    assert.equal(requestedUrls[0]!.includes('secret123'), false);
    assert.deepEqual(outcome, {
      status: 'unmatched',
      gtin: '8934588012112',
      schemaReady: true,
    });

    // GS1 Digital Link with GTIN-14 indicator digit (1-9)
    const gtin14Url = 'https://example.com/01/18934588012119/21/PRIVATESERIAL';
    const v14 = verifyOriginCode(gtin14Url);
    assert.ok(v14 && v14.kind === 'qr_url');
    const gs14 = parseGs1DigitalLink(v14.normalizedUrl);
    assert.equal(extractCatalogLookupGtin(v14, gs14), '18934588012119');
  });

  it('STRICT PRIVACY INVARIANT: never extracts GTIN or calls fetch for IMEI, IMEISV, serials, invalid checksums, or non-GS1 QRs', async () => {
    const forbiddenInputs = [
      '490154203237518', // 15-digit IMEI
      '49-015420-323751-8', // hyphenated IMEI
      'IMEI: 490154203237518',
      '4901542032375101', // 16-digit IMEISV
      'IMEISV:4901542032375101',
      'SN:ABC987654321',
      'F2LZN123ABCD',
      'C02X1234ABCD',
      '8934588012119', // invalid EAN-13 checksum
      '036000291455', // invalid UPC-A checksum
      '89345880', // invalid EAN-8 checksum
      '18934588012110', // invalid GTIN-14 checksum
      'https://shopee.vn/item-i.88201679.27110898667',
      'https://example.com/?serial=SN998877',
      'https://example.com/01/08934588012119/21/SN998877', // invalid GS1 GTIN checksum
      'WIFI:T:WPA;S:RateGuest;P:secret;;',
      'BEGIN:VCARD\nVERSION:3.0\nFN:Rate\nEND:VCARD',
      'javascript:alert(1)',
      'hello world',
    ];

    let fetchCalls = 0;
    const spyFetch = (async () => {
      fetchCalls += 1;
      throw new Error('fetch must never be called for non-GTIN inputs');
    }) as unknown as typeof fetch;

    for (const raw of forbiddenInputs) {
      const verification = verifyOriginCode(raw);
      const gs1 =
        verification?.kind === 'qr_url'
          ? parseGs1DigitalLink(verification.normalizedUrl)
          : null;
      assert.equal(
        extractCatalogLookupGtin(verification, gs1),
        null,
        `must reject catalog lookup for: ${raw}`
      );
      assert.equal(buildOriginLookupApiUrl(raw), null);
      const directResult = await fetchOriginCatalogLookup(raw, {
        fetchImpl: spyFetch,
      });
      assert.deepEqual(directResult, { status: 'idle' });
    }

    assert.equal(fetchCalls, 0);
  });

  it('handles schemaReady: false, 429 rate-limit, network errors, and AbortController cancellation gracefully', async () => {
    const schemaNotReady = await fetchOriginCatalogLookup('8934588012112', {
      fetchImpl: (async () =>
        jsonRes(200, {
          ok: true,
          data: {
            matched: false,
            schemaReady: false,
            gtin: '8934588012112',
            gtinKind: 'ean13',
            match: null,
          },
        })) as typeof fetch,
    });
    assert.deepEqual(schemaNotReady, {
      status: 'unmatched',
      gtin: '8934588012112',
      schemaReady: false,
    });

    const rateLimited = await fetchOriginCatalogLookup('8934588012112', {
      fetchImpl: (async () =>
        jsonRes(429, {
          ok: false,
          error: 'Too many requests',
        })) as typeof fetch,
    });
    assert.deepEqual(rateLimited, {
      status: 'rate_limited',
      gtin: '8934588012112',
    });

    const networkErr = await fetchOriginCatalogLookup('8934588012112', {
      fetchImpl: (async () => {
        throw new Error('ECONNRESET');
      }) as typeof fetch,
    });
    assert.deepEqual(networkErr, {
      status: 'error',
      gtin: '8934588012112',
    });

    const controller = new AbortController();
    controller.abort();
    let abortedFetchCalled = false;
    const aborted = await fetchOriginCatalogLookup('8934588012112', {
      signal: controller.signal,
      fetchImpl: (async () => {
        abortedFetchCalled = true;
        return jsonRes(200, { ok: true, data: { matched: false } });
      }) as typeof fetch,
    });
    assert.equal(aborted, null);
    assert.equal(abortedFetchCalled, false);

    // Rejects unsafe open-redirect hrefs in API payloads (protocol-relative and backslash)
    for (const badHref of ['//evil.example/phish', '/\\evil.example/phish']) {
      const unsafeHrefOutcome = parseOriginLookupPayload('8934588012112', {
        ok: true,
        data: {
          matched: true,
          schemaReady: true,
          match: {
            masterProductId: 'mp-1',
            slug: 'evil',
            name: 'Evil',
            href: badHref,
          },
        },
      });
      assert.deepEqual(unsafeHrefOutcome, {
        status: 'error',
        gtin: '8934588012112',
      });
    }
  });
});

describe('OriginCatalogMatchCard & OriginCodeVerifierPanel rendering (DOS/Rate#4342)', () => {
  const fullMatchedOutcome: OriginCatalogLookupOutcome = {
    status: 'matched',
    gtin: '8934563138165',
    match: {
      masterProductId: '22222222-2222-4222-8222-222222222221',
      slug: 'iphone-16-pro-max-256gb',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      href: '/smartphones/iphone-16-pro-max-256gb',
      thumbnailUrl: 'https://cdn.rate.vn/products/iphone-16-pro-max.webp',
      userRating5: 4.8,
      expertRating5: 4.3,
      totalReviews: 24,
      minPriceVnd: 28_990_000,
      merchantCount: 5,
      matchedIdentifier: {
        identifierType: 'ean13',
        identifierValue: '8934563138165',
        marketCode: 'VN/A',
        gs1PrefixCountry: 'VN',
        countryOfOrigin: 'China',
        authorizedDistributor: 'Apple Vietnam LLC',
        provenance: 'brand_official',
        sourceUrl: 'https://www.apple.com/vn/',
      },
      certifications: [
        {
          id: 'cert-1',
          certType: 'vn_cr_ict',
          certNumber: 'A0123456789',
          issuingAuthority: 'VNTA',
          holderName: 'Apple Vietnam LLC',
          expiresAt: '2029-09-10',
          vietnameseSubLabelRequired: true,
          officialLookupUrl: 'https://vnta.gov.vn/lookup',
          verificationStatus: 'authority_matched',
        },
      ],
    },
  };

  for (const locale of ['vi', 'en'] as const) {
    it(`renders matched Rate card with 5-star ratings only (buyer before expert), price, origin, and VN regulatory badges (${locale})`, () => {
      const html = renderMatchCard(locale, fullMatchedOutcome);
      assert.ok(html.includes('data-testid="origin-catalog-match-card"'));
      assert.ok(html.includes('iPhone 16 Pro Max 256GB'));
      assert.ok(html.includes('Apple'));
      assert.ok(html.includes('data-testid="origin-catalog-match-thumb"'));
      assert.ok(html.includes('object-contain'));
      assert.equal(html.includes('object-cover'), false);
      assert.ok(html.includes('href="/smartphones/iphone-16-pro-max-256gb"'));
      assert.ok(html.includes('data-testid="origin-catalog-match-price"'));
      assert.ok(html.includes('data-testid="origin-catalog-merchant-count"'));
      assert.ok(html.includes('VN/A'));
      assert.ok(html.includes('China'));
      assert.ok(html.includes('Apple Vietnam LLC'));
      assert.ok(html.includes('A0123456789'));
      assert.ok(html.includes('https://vnta.gov.vn/lookup'));
      assert.ok(html.includes('rel="noopener noreferrer nofollow"'));

      // Strictly 5-star ratings: buyer (4.8 / 4,8) BEFORE expert (4.3 / 4,3), zero /10 or 8.6.
      const buyerToken = locale === 'vi' ? '4,8' : '4.8';
      const expertToken = locale === 'vi' ? '4,3' : '4.3';
      const buyerIdx = html.indexOf(buyerToken);
      const expertIdx = html.indexOf(expertToken);
      assert.ok(
        buyerIdx > -1 && expertIdx > -1 && buyerIdx < expertIdx,
        `${locale}: buyer 5-star (${buyerToken}) must appear before expert 5-star (${expertToken})`
      );
      const visibleText = html.replace(/<svg[\s\S]*?<\/svg>/g, '');
      assert.equal(/\/\s*10\b|thang 10|8[.,]6/i.test(visibleText), false);
      assert.equal(/[\u2013\u2014]/.test(visibleText), false);
    });

    it(`renders calm fallback states for schemaReady: false, unmatched, rate_limited, and error (${locale})`, () => {
      const preMigrationHtml = renderMatchCard(locale, {
        status: 'unmatched',
        gtin: '8934588012112',
        schemaReady: false,
      });
      assert.ok(preMigrationHtml.includes('data-schema-ready="false"'));
      assert.ok(preMigrationHtml.includes('<form'));
      assert.equal(preMigrationHtml.includes('schemaReady'), false);
      assert.equal(preMigrationHtml.includes('PGRST'), false);

      const unmatchedHtml = renderMatchCard(locale, {
        status: 'unmatched',
        gtin: '8934588012112',
        schemaReady: true,
      });
      assert.ok(unmatchedHtml.includes('data-schema-ready="true"'));
      assert.ok(unmatchedHtml.includes('<form'));

      const rateLimitedHtml = renderMatchCard(locale, {
        status: 'rate_limited',
        gtin: '8934588012112',
      });
      assert.ok(rateLimitedHtml.includes('data-error-kind="rate_limited"'));
      assert.ok(rateLimitedHtml.includes('<form'));

      const errorHtml = renderMatchCard(locale, {
        status: 'error',
        gtin: '8934588012112',
      });
      assert.ok(errorHtml.includes('data-error-kind="error"'));
      assert.ok(errorHtml.includes('<form'));
    });
  }

  it('renders direct GTIN-14 barcode card and keeps IMEI strictly local without catalog lookup', () => {
    const gtin14Html = renderPanel('vi', '18934588012119');
    assert.ok(gtin14Html.includes('GTIN-14'));
    assert.ok(gtin14Html.includes('1 893 4588 01211 9'));
    assert.ok(gtin14Html.includes('893'));
    assert.ok(gtin14Html.includes('data-testid="origin-honest-disclaimer"'));

    const imeiHtml = renderPanel('en', '490154203237518');
    assert.ok(imeiHtml.includes('data-testid="origin-imei-privacy-badge"'));
    assert.equal(
      imeiHtml.includes('data-testid="origin-catalog-crosscheck"'),
      false
    );
  });

  it('keeps bilingual vi/en parity, zero server-only runtime imports, zero em-dashes, and uses origin-lookup API only', () => {
    const viInspect = (viMessages as { inspect: Record<string, string> })
      .inspect;
    const enInspect = (enMessages as { inspect: Record<string, string> })
      .inspect;
    const viCatalogKeys = Object.keys(viInspect)
      .filter((k) => k.startsWith('originCatalog'))
      .sort();
    const enCatalogKeys = Object.keys(enInspect)
      .filter((k) => k.startsWith('originCatalog'))
      .sort();
    assert.deepEqual(viCatalogKeys, enCatalogKeys);
    assert.ok(viCatalogKeys.length >= 30);

    for (const [locale, dict] of [
      ['vi', viInspect],
      ['en', enInspect],
    ] as const) {
      for (const key of viCatalogKeys) {
        const val = dict[key] ?? '';
        assert.equal(
          /[\u2013\u2014]/.test(val),
          false,
          `${locale}.inspect.${key} must not contain em/en-dash`
        );
        assert.equal(
          /\/\s*10\b|thang 10/i.test(val),
          false,
          `${locale}.inspect.${key} must not mention /10`
        );
      }
    }

    for (const filename of [
      'origin-catalog-lookup.ts',
      'OriginCatalogMatchCard.tsx',
      'OriginCodeVerifierPanel.tsx',
    ]) {
      const src = readFileSync(join(INSPECT_DIR, filename), 'utf8');
      assert.equal(
        src.includes('/api/v1/rate/products'),
        false,
        `${filename} must use /api/v1/rate/origin-lookup instead of /api/v1/rate/products`
      );
      assert.equal(
        /import\s+(?!type\b)[^;]*['"]@\/lib\/product-origin-profile['"]/.test(
          src
        ),
        false,
        `${filename} must only use type-only imports from product-origin-profile to avoid bundling server DB code`
      );
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${filename} must contain zero em-dashes or en-dashes`
      );
      assert.equal(src.includes('object-cover'), false);
      assert.equal(src.includes('bg-white'), false);
      assert.equal(src.includes('react-icons'), false);
      assert.equal(/<Link[\s>]/.test(src), false);
    }
  });

  it('parses optional DOS Chain attestation from origin-lookup and renders compact verify card only when present (DOS/Rate#4365)', () => {
    const sampleUid =
      '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c' as const;
    const parsed = parseOriginLookupPayload('8934563138165', {
      ok: true,
      data: {
        matched: true,
        schemaReady: true,
        match: {
          masterProductId: '22222222-2222-4222-8222-222222222221',
          slug: 'iphone-16-pro-max-256gb',
          name: 'iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          categorySlug: 'smartphones',
          href: '/smartphones/iphone-16-pro-max-256gb',
          userRating5: 4.8,
          expertRating5: 4.3,
          totalReviews: 24,
          minPriceVnd: 28990000,
          merchantCount: 5,
          matchedIdentifier: null,
          certifications: [],
          attestation: {
            attestationUid: sampleUid,
            chainId: 7979,
            schemaUid:
              '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001',
            evidenceBundleHash:
              '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8',
            txHash:
              '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f',
            verifierTier: 1,
            activeCertCount: 1,
            status: 'active',
            revokedAt: null,
            revocationReason: null,
            supersededByUid: null,
            expiresAt: '2028-12-19T00:00:00Z',
          },
        },
      },
    });
    assert.equal(parsed.status, 'matched');
    if (parsed.status !== 'matched') throw new Error('expected matched');
    assert.equal(parsed.match.attestation?.attestationUid, sampleUid);

    const htmlWithAtt = renderMatchCard('vi', parsed);
    assert.ok(htmlWithAtt.includes('data-testid="doschain-origin-badge-card"'));
    assert.ok(htmlWithAtt.includes('data-attestation-status="active"'));
    assert.ok(
      htmlWithAtt.includes(`https://doschain.com/attestation/${sampleUid}`)
    );

    const htmlWithoutAtt = renderMatchCard('vi', fullMatchedOutcome);
    assert.equal(
      htmlWithoutAtt.includes('data-testid="doschain-origin-badge-card"'),
      false
    );

    // DOS/Rate#4374: OriginCatalogMatchCard must pass normalized scanned GTIN as expectedGtin into DosChainOriginVerifyDrawer
    const matchCardSrc = readFileSync(
      join(INSPECT_DIR, 'OriginCatalogMatchCard.tsx'),
      'utf8'
    );
    assert.ok(
      matchCardSrc.includes('expectedGtin={outcome.gtin}'),
      'OriginCatalogMatchCard must pass expectedGtin={outcome.gtin} into DosChainOriginVerifyDrawer'
    );
  });

  it('normalizes originProfile, formats ISO-2 countries, renders conflicted warning, and shows cert holder + expiry (DOS/Rate#4714)', () => {
    // 1. parseOriginLookupPayload normalizes resolved & conflicted originProfile and rejects malformed resolved
    const parsedResolved = parseOriginLookupPayload('8934563138165', {
      ok: true,
      data: {
        matched: true,
        schemaReady: true,
        match: {
          masterProductId: '22222222-2222-4222-8222-222222224714',
          slug: 'jp-supplement',
          name: 'JP Supplement',
          brand: 'DHC',
          categorySlug: 'supplements',
          href: '/supplements/jp-supplement',
          matchedIdentifier: {
            identifierType: 'ean13',
            identifierValue: '8934563138165',
            marketCode: null,
            gs1PrefixCountry: 'JP',
            countryOfOrigin: null,
            authorizedDistributor: null,
            provenance: 'open_catalog',
            sourceUrl: null,
          },
          certifications: [
            {
              id: 'cert-attp-1',
              certType: 'vn_attp_dksp',
              certNumber: '7221/2026/DKSP',
              issuingAuthority: 'VFA (MOH)',
              holderName: 'DHC Vietnam Co., Ltd',
              expiresAt: '2030-06-30',
              vietnameseSubLabelRequired: true,
              officialLookupUrl: 'https://nghidinh15.vfa.gov.vn',
              verificationStatus: 'authority_matched',
            },
          ],
          originProfile: {
            countryOfOrigin: 'JP',
            originStatus: 'resolved',
            conflictingCountries: [],
            provenance: 'open_catalog',
            sourceListingCount: 3,
            sourceUrl: 'https://catalog.example/jp',
          },
        },
      },
    });
    assert.equal(parsedResolved.status, 'matched');
    if (parsedResolved.status !== 'matched')
      throw new Error('expected matched');
    assert.deepEqual(parsedResolved.match.originProfile, {
      countryOfOrigin: 'JP',
      originStatus: 'resolved',
      conflictingCountries: [],
      provenance: 'open_catalog',
      sourceListingCount: 3,
      sourceUrl: 'https://catalog.example/jp',
    });

    const viResolvedHtml = renderMatchCard('vi', parsedResolved);
    assert.ok(viResolvedHtml.includes('Nhật Bản (JP)'));
    assert.ok(
      viResolvedHtml.includes('data-testid="origin-catalog-cert-holder"')
    );
    assert.ok(viResolvedHtml.includes('DHC Vietnam Co., Ltd'));
    assert.ok(
      viResolvedHtml.includes('data-testid="origin-catalog-cert-expires"')
    );
    assert.ok(viResolvedHtml.includes('2030-06-30'));
    assert.equal(
      viResolvedHtml.includes('data-testid="origin-catalog-origin-conflicted"'),
      false
    );

    const enResolvedHtml = renderMatchCard('en', parsedResolved);
    assert.ok(enResolvedHtml.includes('Japan (JP)'));
    assert.ok(enResolvedHtml.includes('Filing holder'));
    assert.ok(enResolvedHtml.includes('Valid until'));

    // 2. Conflicted originProfile fallback when matchedIdentifier.countryOfOrigin is null
    const parsedConflicted = parseOriginLookupPayload('8934563138165', {
      ok: true,
      data: {
        matched: true,
        schemaReady: true,
        match: {
          masterProductId: '22222222-2222-4222-8222-222222224715',
          slug: 'conflicted-item',
          name: 'Conflicted Item',
          brand: 'BrandX',
          categorySlug: 'air-purifiers',
          href: '/air-purifiers/conflicted-item',
          matchedIdentifier: {
            identifierType: 'ean13',
            identifierValue: '8934563138165',
            marketCode: null,
            gs1PrefixCountry: 'CN',
            countryOfOrigin: null,
            authorizedDistributor: null,
            provenance: 'open_catalog',
            sourceUrl: null,
          },
          certifications: [],
          originProfile: {
            countryOfOrigin: 'CN', // must be forced to null for conflicted status
            originStatus: 'conflicted',
            conflictingCountries: ['VN', 'CN', 'invalid', 'CN'],
            provenance: 'open_catalog',
            sourceListingCount: 2,
            sourceUrl: null,
          },
        },
      },
    });
    assert.equal(parsedConflicted.status, 'matched');
    if (parsedConflicted.status !== 'matched') {
      throw new Error('expected matched');
    }
    assert.equal(parsedConflicted.match.originProfile?.countryOfOrigin, null);
    assert.deepEqual(
      parsedConflicted.match.originProfile?.conflictingCountries,
      ['CN', 'VN']
    );

    const viConflictedHtml = renderMatchCard('vi', parsedConflicted);
    assert.ok(
      viConflictedHtml.includes(
        'data-testid="origin-catalog-origin-conflicted"'
      )
    );
    assert.ok(viConflictedHtml.includes('Nguồn xuất xứ chưa thống nhất'));
    assert.ok(viConflictedHtml.includes('Trung Quốc (CN), Việt Nam (VN)'));
    assert.equal(
      viConflictedHtml.includes('data-testid="origin-catalog-origin-country"'),
      false
    );

    const enConflictedHtml = renderMatchCard('en', parsedConflicted);
    assert.ok(enConflictedHtml.includes('Conflicting origin sources'));
    assert.ok(enConflictedHtml.includes('China (CN), Vietnam (VN)'));

    // 3. ISO-2 countryOfOrigin directly on matchedIdentifier is also localized
    const iso2IdentifierOutcome: OriginCatalogLookupOutcome = {
      ...fullMatchedOutcome,
      match: {
        ...fullMatchedOutcome.match,
        matchedIdentifier: {
          ...fullMatchedOutcome.match.matchedIdentifier!,
          countryOfOrigin: 'VN',
        },
      },
    };
    assert.ok(
      renderMatchCard('vi', iso2IdentifierOutcome).includes('Việt Nam (VN)')
    );
    assert.ok(
      renderMatchCard('en', iso2IdentifierOutcome).includes('Vietnam (VN)')
    );

    // 4. Canonical precedence: open_catalog identifier with countryOfOrigin: 'VN'
    //    MUST fail closed when open_catalog originProfile is conflicted (matching PDP)
    const openIdWithConflictedProfile: OriginCatalogLookupOutcome = {
      ...fullMatchedOutcome,
      match: {
        ...fullMatchedOutcome.match,
        matchedIdentifier: {
          ...fullMatchedOutcome.match.matchedIdentifier!,
          countryOfOrigin: 'VN',
          provenance: 'open_catalog',
        },
        originProfile: {
          countryOfOrigin: null,
          originStatus: 'conflicted',
          conflictingCountries: ['CN', 'VN'],
          provenance: 'open_catalog',
          sourceListingCount: 2,
          sourceUrl: null,
        },
      },
    };
    const conflictOverOpenIdHtml = renderMatchCard(
      'vi',
      openIdWithConflictedProfile
    );
    assert.ok(
      conflictOverOpenIdHtml.includes(
        'data-testid="origin-catalog-origin-conflicted"'
      )
    );
    assert.equal(
      conflictOverOpenIdHtml.includes(
        'data-testid="origin-catalog-origin-country"'
      ),
      false,
      'conflicted originProfile must suppress single open_catalog identifier country'
    );

    // 5. Canonical precedence: open_catalog identifier with countryOfOrigin: 'VN'
    //    defers to equal-or-higher trust resolved originProfile ('JP')
    const openIdWithResolvedProfile: OriginCatalogLookupOutcome = {
      ...fullMatchedOutcome,
      match: {
        ...fullMatchedOutcome.match,
        matchedIdentifier: {
          ...fullMatchedOutcome.match.matchedIdentifier!,
          countryOfOrigin: 'VN',
          provenance: 'open_catalog',
        },
        originProfile: {
          countryOfOrigin: 'JP',
          originStatus: 'resolved',
          conflictingCountries: [],
          provenance: 'open_catalog',
          sourceListingCount: 3,
          sourceUrl: null,
        },
      },
    };
    const resolvedOverOpenIdHtml = renderMatchCard(
      'en',
      openIdWithResolvedProfile
    );
    assert.ok(resolvedOverOpenIdHtml.includes('Japan (JP)'));
    assert.equal(resolvedOverOpenIdHtml.includes('Vietnam (VN)'), false);

    // 6. Provenance attribution: brand_official identifier (no country) + open_catalog
    //    originProfile shows inline Open catalog provenance badge beside the country row
    const brandIdWithOpenProfile: OriginCatalogLookupOutcome = {
      ...fullMatchedOutcome,
      match: {
        ...fullMatchedOutcome.match,
        matchedIdentifier: {
          ...fullMatchedOutcome.match.matchedIdentifier!,
          countryOfOrigin: null,
          provenance: 'brand_official',
        },
        originProfile: {
          countryOfOrigin: 'JP',
          originStatus: 'resolved',
          conflictingCountries: [],
          provenance: 'open_catalog',
          sourceListingCount: 3,
          sourceUrl: null,
        },
      },
    };
    const brandIdOpenProfileHtml = renderMatchCard(
      'en',
      brandIdWithOpenProfile
    );
    assert.ok(brandIdOpenProfileHtml.includes('Brand official'));
    assert.ok(
      brandIdOpenProfileHtml.includes(
        'data-testid="origin-catalog-origin-profile-prov"'
      )
    );
    assert.ok(brandIdOpenProfileHtml.includes('Open catalog'));
  });

  it('normalizes server displayOrigin in parseOriginLookupPayload and prefers it in OriginCatalogMatchCard (DOS/Rate#4721)', () => {
    // 1. Server resolved displayOrigin from a sibling brand_official identifier
    //    overrides a scanned open_catalog matchedIdentifier + conflicted originProfile
    const parsedResolved = parseOriginLookupPayload('8934563138165', {
      ok: true,
      data: {
        matched: true,
        schemaReady: true,
        match: {
          masterProductId: '22222222-2222-4222-8222-222222224721',
          slug: 'sibling-brand-official-product',
          name: 'Sibling Brand Official Product',
          brand: 'RateBrand',
          categorySlug: 'supplements',
          href: '/supplements/sibling-brand-official-product',
          matchedIdentifier: {
            identifierType: 'ean13',
            identifierValue: '8934563138165',
            marketCode: null,
            gs1PrefixCountry: 'VN',
            countryOfOrigin: 'CN',
            authorizedDistributor: null,
            provenance: 'open_catalog',
            sourceUrl: null,
          },
          certifications: [],
          originProfile: {
            countryOfOrigin: null,
            originStatus: 'conflicted',
            conflictingCountries: ['CN', 'VN'],
            provenance: 'open_catalog',
            sourceListingCount: 3,
            sourceUrl: null,
          },
          displayOrigin: {
            status: 'resolved',
            countryOfOrigin: 'JP',
            provenance: 'brand_official',
            source: 'identifier',
            sourceUrl: 'https://brand.example/specs',
            sourceListingCount: null,
            conflictingCountries: [],
          },
        },
      },
    });
    assert.equal(parsedResolved.status, 'matched');
    if (parsedResolved.status !== 'matched') {
      throw new Error('expected matched');
    }
    assert.deepEqual(parsedResolved.match.displayOrigin, {
      status: 'resolved',
      countryOfOrigin: 'JP',
      provenance: 'brand_official',
      source: 'identifier',
      sourceUrl: 'https://brand.example/specs',
      sourceListingCount: null,
      conflictingCountries: [],
    });

    const enResolvedHtml = renderMatchCard('en', parsedResolved);
    assert.ok(enResolvedHtml.includes('Japan (JP)'));
    assert.equal(enResolvedHtml.includes('China (CN)'), false);
    assert.equal(
      enResolvedHtml.includes('data-testid="origin-catalog-origin-conflicted"'),
      false
    );
    assert.ok(
      enResolvedHtml.includes(
        'data-testid="origin-catalog-origin-profile-prov"'
      )
    );
    assert.ok(enResolvedHtml.includes('Brand official'));

    // 2. Server conflicted displayOrigin deduplicates/sorts ISO-2 conflictingCountries
    //    and rejects invalid status/source/non-ISO-2 origin_profile country
    const parsedConflicted = parseOriginLookupPayload('8934563138165', {
      ok: true,
      data: {
        matched: true,
        schemaReady: true,
        match: {
          masterProductId: '22222222-2222-4222-8222-222222224722',
          slug: 'server-conflicted-product',
          name: 'Server Conflicted Product',
          brand: 'RateBrand',
          categorySlug: 'supplements',
          href: '/supplements/server-conflicted-product',
          matchedIdentifier: {
            identifierType: 'ean13',
            identifierValue: '8934563138165',
            marketCode: null,
            gs1PrefixCountry: 'VN',
            countryOfOrigin: 'VN',
            authorizedDistributor: null,
            provenance: 'open_catalog',
            sourceUrl: null,
          },
          certifications: [],
          displayOrigin: {
            status: 'conflicted',
            countryOfOrigin: 'VN', // forced to null on conflicted
            provenance: 'regulatory_registry',
            source: 'origin_profile',
            sourceUrl: 'javascript:alert(1)', // stripped to null
            sourceListingCount: 4,
            conflictingCountries: ['VN', 'JP', 'bad', 'JP'],
          },
        },
      },
    });
    assert.equal(parsedConflicted.status, 'matched');
    if (parsedConflicted.status !== 'matched') {
      throw new Error('expected matched');
    }
    assert.deepEqual(parsedConflicted.match.displayOrigin, {
      status: 'conflicted',
      countryOfOrigin: null,
      provenance: 'regulatory_registry',
      source: 'origin_profile',
      sourceUrl: null,
      sourceListingCount: 4,
      conflictingCountries: ['JP', 'VN'],
    });

    const viConflictedHtml = renderMatchCard('vi', parsedConflicted);
    assert.ok(
      viConflictedHtml.includes(
        'data-testid="origin-catalog-origin-conflicted"'
      )
    );
    assert.ok(viConflictedHtml.includes('Nhật Bản (JP), Việt Nam (VN)'));

    // 3. Invalid displayOrigin (e.g. non-ISO-2 origin_profile country) normalizes to null
    //    and falls back to resolveCatalogDisplayOrigin(matchedIdentifier, originProfile)
    const parsedInvalid = parseOriginLookupPayload('8934563138165', {
      ok: true,
      data: {
        matched: true,
        schemaReady: true,
        match: {
          masterProductId: '22222222-2222-4222-8222-222222224723',
          slug: 'fallback-product',
          name: 'Fallback Product',
          brand: 'RateBrand',
          categorySlug: 'supplements',
          href: '/supplements/fallback-product',
          matchedIdentifier: {
            identifierType: 'ean13',
            identifierValue: '8934563138165',
            marketCode: null,
            gs1PrefixCountry: 'VN',
            countryOfOrigin: 'KR',
            authorizedDistributor: null,
            provenance: 'brand_official',
            sourceUrl: null,
          },
          certifications: [],
          displayOrigin: {
            status: 'resolved',
            countryOfOrigin: 'invalid-code',
            provenance: 'open_catalog',
            source: 'origin_profile',
            sourceUrl: null,
            sourceListingCount: 2,
            conflictingCountries: [],
          },
        },
      },
    });
    assert.equal(parsedInvalid.status, 'matched');
    if (parsedInvalid.status !== 'matched') {
      throw new Error('expected matched');
    }
    assert.equal(parsedInvalid.match.displayOrigin, null);
    assert.ok(
      renderMatchCard('en', parsedInvalid).includes('South Korea (KR)')
    );
  });

  it('uses provenance-aware country labels on /inspect for open_catalog vs authoritative records (DOS/Rate#5469)', () => {
    const openCatalogOutcome: OriginCatalogLookupOutcome = {
      status: 'matched',
      gtin: '8934563138165',
      match: {
        masterProductId: '22222222-2222-4222-8222-222222225469',
        slug: 'dell-pro-e2225hm',
        name: 'Dell Pro E2225HM',
        brand: 'Dell',
        categorySlug: 'monitors',
        href: '/monitors/dell-pro-e2225hm',
        thumbnailUrl: null,
        userRating5: null,
        expertRating5: null,
        totalReviews: 0,
        minPriceVnd: null,
        merchantCount: null,
        matchedIdentifier: {
          identifierType: 'ean13',
          identifierValue: '8934563138165',
          marketCode: null,
          gs1PrefixCountry: 'VN',
          countryOfOrigin: null,
          authorizedDistributor: null,
          provenance: 'open_catalog',
          sourceUrl: null,
        },
        certifications: [],
        originProfile: {
          countryOfOrigin: 'US',
          originStatus: 'resolved',
          conflictingCountries: [],
          provenance: 'open_catalog',
          sourceListingCount: 1,
          sourceUrl: 'https://tiki.vn/example',
        },
      },
    };

    const viOpenHtml = renderMatchCard('vi', openCatalogOutcome);
    assert.ok(viOpenHtml.includes('Nơi sản xuất theo thông tin nơi bán'));
    assert.equal(
      viOpenHtml.includes('Nơi sản xuất trên bao bì'),
      false,
      '/inspect must not describe open_catalog origin as printed on box (vi)'
    );

    const enOpenHtml = renderMatchCard('en', openCatalogOutcome);
    assert.ok(
      enOpenHtml.includes('Manufacturing country, as stated by sellers')
    );
    assert.equal(
      enOpenHtml.includes('Manufacturing country on box'),
      false,
      '/inspect must not describe open_catalog origin as printed on box (en)'
    );

    // Authoritative provenances keep box wording on /inspect
    for (const provenance of [
      'brand_official',
      'regulatory_registry',
    ] as const) {
      const officialOutcome: OriginCatalogLookupOutcome = {
        ...openCatalogOutcome,
        match: {
          ...openCatalogOutcome.match,
          matchedIdentifier: {
            ...openCatalogOutcome.match.matchedIdentifier!,
            countryOfOrigin: 'JP',
            provenance,
          },
          originProfile: null,
        },
      };
      assert.ok(
        renderMatchCard('vi', officialOutcome).includes(
          'Nơi sản xuất trên bao bì'
        )
      );
      assert.ok(
        renderMatchCard('en', officialOutcome).includes(
          'Manufacturing country on box'
        )
      );
    }

    // authorized_distributor uses general label without claiming printed on box
    const distributorOutcome: OriginCatalogLookupOutcome = {
      ...openCatalogOutcome,
      match: {
        ...openCatalogOutcome.match,
        matchedIdentifier: {
          ...openCatalogOutcome.match.matchedIdentifier!,
          countryOfOrigin: 'TH',
          provenance: 'authorized_distributor',
        },
        originProfile: null,
      },
    };
    const viDistHtml = renderMatchCard('vi', distributorOutcome);
    assert.ok(viDistHtml.includes('Nơi sản xuất:'));
    assert.equal(viDistHtml.includes('Nơi sản xuất trên bao bì'), false);

    const enDistHtml = renderMatchCard('en', distributorOutcome);
    assert.ok(enDistHtml.includes('Manufacturing country:'));
    assert.equal(enDistHtml.includes('Manufacturing country on box'), false);
  });
});
