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
import {
  buildDosChainVerifyLabels,
  computeMasterProductHashBrowser,
  DOS_CHAIN_MAINNET_CONFIG,
  RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
} from '@/lib/product-origin-verify-client';
import {
  buildDosChainAttestationPropKey,
  resolveDosChainVerifyResultCopy,
  verifyDosChainOriginWithRefresh,
} from '../DosChainOriginVerifyDrawer';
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
    assert.ok(html.includes('href="/inspect?tab=origin&amp;q=8934563138165"'));
    assert.ok(html.includes('data-testid="pdv-origin-summary-strip"'));
    assert.ok(html.includes('data-testid="pdv-origin-summary-country"'));
    assert.ok(html.includes('data-testid="pdv-origin-summary-certs"'));
    assert.ok(html.includes('data-testid="pdv-origin-summary-identifiers"'));
    assert.equal(
      html.includes('data-testid="doschain-origin-badge-card"'),
      false
    );
  });

  it('renders DOS Chain 1-click verify badge & status variants ONLY when attestation exists (DOS/Rate#4365)', () => {
    const tVi = makeTranslator(
      viMessages.productOrigin as Record<string, string>
    );
    const tEn = makeTranslator(
      enMessages.productOrigin as Record<string, string>
    );
    const drawerSrc = readFileSync(
      join(TEST_DIR, '../DosChainOriginVerifyDrawer.tsx'),
      'utf8'
    );
    assert.equal(
      drawerSrc.includes('\u2014'),
      false,
      'drawer must not contain em-dash'
    );
    assert.equal(
      drawerSrc.includes('\u2013'),
      false,
      'drawer must not contain en-dash'
    );
    assert.equal(
      drawerSrc.includes('/10'),
      false,
      'drawer must not mention /10'
    );
    assert.equal(
      drawerSrc.includes('bg-white'),
      false,
      'drawer must use semantic tokens'
    );
    assert.equal(drawerSrc.includes('object-cover'), false);
    assert.equal(drawerSrc.includes('react-icons'), false);
    assert.equal(
      /import\s+(?!type\b)[^;]*['"]@\/lib\/product-origin-profile['"]/.test(
        drawerSrc
      ),
      false,
      'drawer must never import server DB runtime from product-origin-profile'
    );
    assert.ok(
      drawerSrc.includes('refreshAttestationSummaryFromOriginLookup'),
      'drawer must best-effort refresh live DB attestation state before on-chain proof verification (DOS/Rate#4374)'
    );
    assert.ok(
      drawerSrc.includes('buildUnavailableOriginProofResult'),
      'drawer must catch unexpected verification errors fail-closed to unavailable state (DOS/Rate#4385)'
    );
    assert.ok(
      /} catch \{\s*if \(controller\.signal\.aborted\) return;\s*setResult\(buildUnavailableOriginProofResult\(activeSummary\)\);/.test(
        drawerSrc
      ),
      'runVerification must guard unexpected throws with an abort-aware fail-closed catch block (DOS/Rate#4385)'
    );

    const sampleUid =
      '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c' as const;
    const baseAtt = {
      attestationUid: sampleUid,
      chainId: 7979 as const,
      schemaUid:
        '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001' as const,
      evidenceBundleHash:
        '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8' as const,
      txHash:
        '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f' as const,
      verifierTier: 1 as const,
      activeCertCount: 2,
      revokedAt: null,
      revocationReason: null,
      supersededByUid: null,
      expiresAt: '2027-12-19T00:00:00Z',
    };

    for (const status of [
      'active',
      'regulatory_revoked',
      'superseded',
      'expired',
    ] as const) {
      const html = renderToStaticMarkup(
        React.createElement(ProductOriginRegulatorySection, {
          profile: {
            schemaReady: true,
            identifiers: [],
            certifications: [],
            attestation: { ...baseAtt, status },
          },
          categorySlug: 'smartphones',
          masterProductId: '22222222-2222-4222-8222-222222222221',
          t: status === 'active' ? tVi : tEn,
        })
      );
      assert.ok(html.includes('data-state="populated"'));
      assert.ok(html.includes('data-testid="doschain-origin-badge-card"'));
      assert.ok(html.includes(`data-attestation-status="${status}"`));
      assert.ok(html.includes('data-testid="doschain-origin-verify-btn"'));
      assert.ok(html.includes(`https://doschain.com/attestation/${sampleUid}`));
      assert.ok(html.includes(`https://doscan.io/tx/${baseAtt.txHash}`));
    }
  });

  it('tracks normalized expectedGtins in DosChainOriginVerifyDrawer attestationPropKey so multi-GTIN updates reset state (DOS/Rate#4390)', () => {
    const drawerSrc = readFileSync(
      join(TEST_DIR, '../DosChainOriginVerifyDrawer.tsx'),
      'utf8'
    );
    assert.ok(
      drawerSrc.includes('buildDosChainAttestationPropKey({'),
      'drawer must compute attestationPropKey via buildDosChainAttestationPropKey'
    );
    assert.ok(
      drawerSrc.includes('expectedGtins,'),
      'drawer must pass expectedGtins into attestationPropKey'
    );

    const baseAtt = {
      attestationUid:
        '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c' as const,
      chainId: 7979 as const,
      schemaUid:
        '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001' as const,
      evidenceBundleHash:
        '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8' as const,
      txHash:
        '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f' as const,
      verifierTier: 1 as const,
      activeCertCount: 2,
      status: 'active' as const,
      revokedAt: null,
      revocationReason: null,
      supersededByUid: null,
      expiresAt: '2027-12-19T00:00:00Z',
    };
    const masterId = '22222222-2222-4222-8222-222222222221';

    const keySingle = buildDosChainAttestationPropKey({
      attestation: baseAtt,
      expectedMasterProductId: masterId,
      expectedGtins: ['8934563138165'],
    });
    const keySingleSameContentNewArray = buildDosChainAttestationPropKey({
      attestation: baseAtt,
      expectedMasterProductId: masterId,
      expectedGtins: [' 893-4563-138165 ', '8934563138165', ''],
    });
    const keyMultiAdded = buildDosChainAttestationPropKey({
      attestation: baseAtt,
      expectedMasterProductId: masterId,
      expectedGtins: ['8934563138165', '0195949035937'],
    });
    const keyMultiReordered = buildDosChainAttestationPropKey({
      attestation: baseAtt,
      expectedMasterProductId: masterId,
      expectedGtins: ['0195949035937', '8934563138165'],
    });
    const keyDifferentGtin = buildDosChainAttestationPropKey({
      attestation: baseAtt,
      expectedMasterProductId: masterId,
      expectedGtins: ['0195949035937'],
    });
    const keyEmptyGtins = buildDosChainAttestationPropKey({
      attestation: baseAtt,
      expectedMasterProductId: masterId,
      expectedGtins: [],
    });
    const keyNullGtins = buildDosChainAttestationPropKey({
      attestation: baseAtt,
      expectedMasterProductId: masterId,
      expectedGtins: null,
    });
    const keyWithExpectedGtin = buildDosChainAttestationPropKey({
      attestation: baseAtt,
      expectedMasterProductId: masterId,
      expectedGtin: '8934563138165',
      expectedGtins: ['8934563138165'],
    });

    // Equivalent GTIN sets stay stable across re-renders (no spurious resets)
    assert.equal(keySingle, keySingleSameContentNewArray);
    assert.equal(keyMultiAdded, keyMultiReordered);
    assert.equal(keyEmptyGtins, keyNullGtins);

    // Meaningful expectedGtins / expectedGtin changes always produce a new key
    assert.notEqual(keySingle, keyMultiAdded);
    assert.notEqual(keySingle, keyDifferentGtin);
    assert.notEqual(keySingle, keyEmptyGtins);
    assert.notEqual(keyMultiAdded, keyDifferentGtin);
    assert.notEqual(keySingle, keyWithExpectedGtin);
  });

  it('fails closed to unavailable (REFRESH_RATE_LIMITED) in DosChainOriginVerifyDrawer when ?fresh=1 refresh returns HTTP 429 (DOS/Rate#4395)', async () => {
    const sampleUid =
      '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c' as const;
    const masterId = '22222222-2222-4222-8222-222222222221';
    const gtin13 = '8934563138165';
    const baseAtt = {
      attestationUid: sampleUid,
      chainId: 7979 as const,
      schemaUid:
        '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001' as const,
      evidenceBundleHash:
        '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8' as const,
      txHash:
        '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f' as const,
      verifierTier: 1 as const,
      activeCertCount: 2,
      status: 'active' as const,
      revokedAt: null,
      revocationReason: null,
      supersededByUid: null,
      expiresAt: '2028-12-19T00:00:00Z',
    };

    // 1. When ?fresh=1 returns HTTP 429, drawer verification fails closed to unavailable
    //    (REFRESH_RATE_LIMITED) without calling DOS Chain / evidence endpoints or returning verified
    const requestedUrls: string[] = [];
    let refreshedCallbackCount = 0;
    const throttledOutcome = await verifyDosChainOriginWithRefresh({
      currentSummary: baseAtt,
      expectedMasterProductId: masterId,
      expectedGtin: gtin13,
      nowMs: Date.parse('2026-12-19T00:00:00Z'),
      onSummaryRefreshed: () => {
        refreshedCallbackCount += 1;
      },
      fetchImpl: (async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/api/v1/rate/origin-lookup')) {
          return new Response(
            JSON.stringify({ ok: false, code: 'RATE_LIMIT_EXCEEDED' }),
            { status: 429, headers: { 'Content-Type': 'application/json' } }
          );
        }
        throw new Error(
          `must not fetch on-chain or evidence endpoint after ?fresh=1 429: ${url}`
        );
      }) as typeof fetch,
    });

    assert.ok(throttledOutcome);
    assert.equal(throttledOutcome.status, 'unavailable');
    assert.equal(throttledOutcome.ok, false);
    assert.equal(throttledOutcome.reason, 'REFRESH_RATE_LIMITED');
    assert.equal(refreshedCallbackCount, 0);
    assert.equal(requestedUrls.length, 1);
    assert.ok(
      requestedUrls[0]!.includes(
        `/api/v1/rate/origin-lookup?code=${gtin13}&fresh=1`
      )
    );

    // 2. Dedicated localized vi/en rate-limited copy resolves for both productOrigin & inspect label sets
    const labelSets = [
      buildDosChainVerifyLabels(
        makeTranslator(viMessages.productOrigin as Record<string, string>),
        'dosChain'
      ),
      buildDosChainVerifyLabels(
        makeTranslator(enMessages.productOrigin as Record<string, string>),
        'dosChain'
      ),
      buildDosChainVerifyLabels(
        makeTranslator(viMessages.inspect as Record<string, string>),
        'originCatalogDosChain'
      ),
      buildDosChainVerifyLabels(
        makeTranslator(enMessages.inspect as Record<string, string>),
        'originCatalogDosChain'
      ),
    ];

    for (const labels of labelSets) {
      const rateLimitedCopy = resolveDosChainVerifyResultCopy(
        throttledOutcome,
        labels
      );
      assert.equal(rateLimitedCopy.title, labels.resultRateLimitedTitle);
      assert.equal(rateLimitedCopy.description, labels.resultRateLimitedDesc);
      assert.notEqual(rateLimitedCopy.title, labels.resultUnavailableTitle);
      assert.equal(rateLimitedCopy.title.includes('\u2014'), false);
      assert.equal(rateLimitedCopy.title.includes('\u2013'), false);
      assert.equal(rateLimitedCopy.description.includes('\u2014'), false);
      assert.equal(rateLimitedCopy.description.includes('\u2013'), false);

      // Generic unavailable reason still uses standard unavailable copy
      const genericCopy = resolveDosChainVerifyResultCopy(
        { ...throttledOutcome, reason: 'NETWORK_ERROR' },
        labels
      );
      assert.equal(genericCopy.title, labels.resultUnavailableTitle);
      assert.equal(genericCopy.description, labels.resultUnavailableDesc);
    }

    // 3. When ?fresh=1 succeeds with DB revocation, drawer adopts refreshed summary and fails closed
    const expectedProductHash = computeMasterProductHashBrowser(masterId);
    assert.ok(expectedProductHash);
    const encoder = new TextEncoder();
    const rawEvidence = JSON.stringify({
      schema: RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
      masterProductId: masterId,
      masterProductHash: expectedProductHash,
      gtin14: `0${gtin13}`,
      certifications: [],
    });
    const rawEvidenceBytes = encoder.encode(rawEvidence);
    const digest = await globalThis.crypto.subtle.digest(
      'SHA-256',
      rawEvidenceBytes
    );
    const digestHex = `0x${Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')}` as `0x${string}`;

    const refreshedSummaries: string[] = [];
    const revokedOutcome = await verifyDosChainOriginWithRefresh({
      currentSummary: {
        ...baseAtt,
        evidenceBundleHash: digestHex,
      },
      expectedMasterProductId: masterId,
      expectedGtin: gtin13,
      nowMs: Date.parse('2026-12-19T00:00:00Z'),
      onSummaryRefreshed: (next) => {
        refreshedSummaries.push(next.status);
      },
      fetchImpl: (async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/rate/origin-lookup')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                matched: true,
                schemaReady: true,
                match: {
                  masterProductId: masterId,
                  attestation: {
                    ...baseAtt,
                    evidenceBundleHash: digestHex,
                    status: 'regulatory_revoked',
                    revokedAt: '2026-12-19T01:00:00Z',
                    revocationReason: 'regulatory_revoked',
                  },
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/rate/origin-evidence/')) {
          return new Response(rawEvidenceBytes, {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-Content-Sha256': digestHex,
            },
          });
        }
        return new Response(
          JSON.stringify({
            uid: sampleUid,
            status: 'valid',
            chainId: 7979,
            attester: DOS_CHAIN_MAINNET_CONFIG.contracts.DOSAttester,
            schemaUid: baseAtt.schemaUid,
            schemaName: RATE_PRODUCT_ORIGIN_SCHEMA_NAME,
            expirationTime: 0,
            revocationTime: 0,
            decodedPayload: {
              masterProductHash: expectedProductHash,
              gtin14: `0${gtin13}`,
              originCountry: 'VN',
              certBundleHash: digestHex,
              verifierTier: 1,
              activeCertCount: 2,
              verifiedAt: 1766102400,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });

    assert.deepEqual(refreshedSummaries, ['regulatory_revoked']);
    assert.ok(revokedOutcome);
    assert.equal(revokedOutcome.ok, false);
    assert.equal(revokedOutcome.status, 'revoked');
    assert.equal(revokedOutcome.reason, 'DB_REGULATORY_REVOKED');
  });

  it('renders standalone resolved origin + provenance badge with 0 identifiers and alongside FMCG certifications (DOS/Rate#4419)', () => {
    const tVi = makeTranslator(
      viMessages.productOrigin as Record<string, string>
    );
    const tEn = makeTranslator(
      enMessages.productOrigin as Record<string, string>
    );
    const masterId = '22222222-2222-4222-8222-222222224419';

    // 1. Standalone resolved origin with 0 identifiers + VN DKSP certification (FMCG case)
    const fmcgViHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [],
          certifications: [
            {
              id: '20000000-0000-4000-8000-000000004419',
              masterProductId: masterId,
              itemId: null,
              certType: 'vn_attp_dksp',
              certNumber: '7221/2019/DKSP',
              issuingAuthority: 'Cục ATTP (Bộ Y tế)',
              holderName: null,
              holderBusinessId: null,
              issuedAt: '2019-06-01',
              expiresAt: null,
              vietnameseSubLabelRequired: true,
              officialLookupUrl: 'https://nghidinh15.vfa.gov.vn',
              verificationStatus: 'authority_matched',
              provenance: 'regulatory_registry',
              notes: null,
            },
          ],
          originProfile: {
            masterProductId: masterId,
            countryOfOrigin: 'JP',
            originStatus: 'resolved',
            conflictingCountries: [],
            provenance: 'open_catalog',
            sourceUrl: 'https://catalog.example/jp-supplement',
            sourceListingCount: 3,
            verifiedAt: null,
          },
        },
        categorySlug: 'supplements',
        masterProductId: masterId,
        locale: 'vi',
        t: tVi,
      })
    );

    assert.ok(fmcgViHtml.includes('data-state="populated"'));
    assert.ok(fmcgViHtml.includes('data-testid="pdv-origin-standalone-card"'));
    assert.ok(fmcgViHtml.includes('data-origin-status="resolved"'));
    assert.ok(fmcgViHtml.includes('data-origin-source="origin_profile"'));
    assert.ok(fmcgViHtml.includes('data-origin-country="JP"'));
    assert.ok(fmcgViHtml.includes('data-testid="pdv-origin-country-value"'));
    assert.ok(fmcgViHtml.includes('Nhật Bản (JP)'));
    assert.ok(fmcgViHtml.includes('Danh mục mở'));
    assert.ok(fmcgViHtml.includes('Số nguồn đồng thuận'));
    assert.ok(fmcgViHtml.includes('7221/2019/DKSP'));
    assert.ok(fmcgViHtml.includes('https://catalog.example/jp-supplement'));
    assert.ok(fmcgViHtml.includes('rel="noopener noreferrer nofollow"'));

    // 2. Standalone resolved origin with 0 identifiers and 0 certifications (identifier-less electronics/appliances)
    const enStandaloneHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [],
          certifications: [],
          originProfile: {
            masterProductId: masterId,
            countryOfOrigin: 'TH',
            originStatus: 'resolved',
            conflictingCountries: [],
            provenance: 'authorized_distributor',
            sourceUrl: null,
            sourceListingCount: 2,
            verifiedAt: null,
          },
        },
        categorySlug: 'air-conditioners',
        masterProductId: masterId,
        locale: 'en',
        t: tEn,
      })
    );

    assert.ok(enStandaloneHtml.includes('data-state="populated"'));
    assert.ok(enStandaloneHtml.includes('data-origin-country="TH"'));
    assert.ok(enStandaloneHtml.includes('Thailand (TH)'));
    assert.ok(enStandaloneHtml.includes('Authorized distributor'));
    assert.equal(
      enStandaloneHtml.includes('Agreeing retail sources'),
      false,
      'authorized_distributor provenance must not show open-catalog retail agreement label'
    );
    assert.ok(enStandaloneHtml.includes('Product-level manufacturing origin'));
  });

  it('renders conflicted originProfile strictly fail-closed without any single country value (DOS/Rate#4419)', () => {
    const tVi = makeTranslator(
      viMessages.productOrigin as Record<string, string>
    );
    const tEn = makeTranslator(
      enMessages.productOrigin as Record<string, string>
    );
    const masterId = '22222222-2222-4222-8222-222222224420';

    const conflictedHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [],
          certifications: [],
          originProfile: {
            masterProductId: masterId,
            countryOfOrigin: null,
            originStatus: 'conflicted',
            conflictingCountries: ['CN', 'VN'],
            provenance: 'open_catalog',
            sourceUrl: null,
            sourceListingCount: 2,
            verifiedAt: null,
          },
        },
        categorySlug: 'air-purifiers',
        masterProductId: masterId,
        locale: 'en',
        t: tEn,
      })
    );

    assert.ok(conflictedHtml.includes('data-state="populated"'));
    assert.ok(
      conflictedHtml.includes('data-testid="pdv-origin-standalone-card"')
    );
    assert.ok(conflictedHtml.includes('data-origin-status="conflicted"'));
    assert.equal(
      conflictedHtml.includes('data-origin-country='),
      false,
      'conflicted state must never emit a single resolved data-origin-country'
    );
    assert.equal(
      conflictedHtml.includes('data-testid="pdv-origin-country-value"'),
      false,
      'conflicted state must never render a single resolved country element'
    );
    assert.ok(conflictedHtml.includes('Conflicting origin sources'));
    assert.ok(
      conflictedHtml.includes('data-testid="pdv-origin-conflicting-countries"')
    );
    assert.ok(conflictedHtml.includes('China (CN), Vietnam (VN)'));
    assert.ok(conflictedHtml.includes('Retail sources checked'));
    assert.equal(
      conflictedHtml.includes('Agreeing retail sources'),
      false,
      'conflicted state must never claim sources agree'
    );

    // Unknown originProfile with 0 identifiers/certs falls back to checklist card
    const unknownHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [],
          certifications: [],
          originProfile: {
            masterProductId: masterId,
            countryOfOrigin: null,
            originStatus: 'unknown',
            conflictingCountries: [],
            provenance: 'open_catalog',
            sourceUrl: null,
            sourceListingCount: 0,
            verifiedAt: null,
          },
        },
        categorySlug: 'cosmetics',
        masterProductId: masterId,
        locale: 'vi',
        t: tVi,
      })
    );
    assert.ok(unknownHtml.includes('data-state="checklist"'));
    assert.equal(
      unknownHtml.includes('data-testid="pdv-origin-standalone-card"'),
      false
    );
  });

  it('respects provenance precedence in UI and wires PDV spec-row origin_country deduplication (DOS/Rate#4419)', () => {
    const tEn = makeTranslator(
      enMessages.productOrigin as Record<string, string>
    );
    const masterId = '22222222-2222-4222-8222-222222224421';

    // 1. Authoritative brand_official identifier wins -> rendered inside identifier card (no redundant standalone card)
    const brandOfficialHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [
            {
              id: '10000000-0000-4000-8000-000000004421',
              masterProductId: masterId,
              itemId: null,
              identifierType: 'brand_mpn',
              identifierValue: 'MODEL-VN',
              normalizedValue: 'MODEL-VN',
              marketCode: 'VN',
              gs1PrefixCountry: null,
              countryOfOrigin: 'VN',
              authorizedDistributor: 'Official VN',
              provenance: 'brand_official',
              sourceUrl: 'https://brand.example/vn',
              verifiedAt: '2026-12-19T00:00:00Z',
            },
          ],
          certifications: [],
          originProfile: {
            masterProductId: masterId,
            countryOfOrigin: 'CN',
            originStatus: 'resolved',
            conflictingCountries: [],
            provenance: 'open_catalog',
            sourceUrl: null,
            sourceListingCount: 2,
            verifiedAt: null,
          },
        },
        categorySlug: 'smartphones',
        masterProductId: masterId,
        locale: 'en',
        t: tEn,
      })
    );
    assert.ok(brandOfficialHtml.includes('Vietnam (VN)'));
    assert.equal(
      brandOfficialHtml.includes('data-testid="pdv-origin-standalone-card"'),
      false,
      'authoritative identifier origin should not render a duplicate standalone origin card'
    );

    // 2. Standalone originProfile takes precedence over open_catalog identifier
    //    and suppresses the superseded open_catalog identifier's country row
    const profileOverOpenHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [
            {
              id: '10000000-0000-4000-8000-000000004422',
              masterProductId: masterId,
              itemId: null,
              identifierType: 'sku',
              identifierValue: 'SKU-123',
              normalizedValue: 'SKU-123',
              marketCode: null,
              gs1PrefixCountry: null,
              countryOfOrigin: 'CN',
              authorizedDistributor: null,
              provenance: 'open_catalog',
              sourceUrl: null,
              verifiedAt: null,
            },
          ],
          certifications: [],
          originProfile: {
            masterProductId: masterId,
            countryOfOrigin: 'JP',
            originStatus: 'resolved',
            conflictingCountries: [],
            provenance: 'authorized_distributor',
            sourceUrl: null,
            sourceListingCount: 3,
            verifiedAt: null,
          },
        },
        categorySlug: 'cosmetics',
        masterProductId: masterId,
        locale: 'en',
        t: tEn,
      })
    );
    assert.ok(
      profileOverOpenHtml.includes('data-testid="pdv-origin-standalone-card"')
    );
    assert.ok(profileOverOpenHtml.includes('data-origin-country="JP"'));
    assert.ok(profileOverOpenHtml.includes('Japan (JP)'));
    assert.equal(
      profileOverOpenHtml.includes('China (CN)'),
      false,
      'superseded open_catalog identifier must not render a contradicting country row'
    );

    // 2b. Conflicted originProfile paired with open_catalog identifier MUST stay
    //     strictly fail-closed and hide the identifier's single country row
    const conflictedWithOpenIdHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [
            {
              id: '10000000-0000-4000-8000-000000004423',
              masterProductId: masterId,
              itemId: null,
              identifierType: 'sku',
              identifierValue: 'SKU-CONFLICT',
              normalizedValue: 'SKU-CONFLICT',
              marketCode: null,
              gs1PrefixCountry: null,
              countryOfOrigin: 'DE',
              authorizedDistributor: null,
              provenance: 'open_catalog',
              sourceUrl: null,
              verifiedAt: null,
            },
          ],
          certifications: [],
          originProfile: {
            masterProductId: masterId,
            countryOfOrigin: null,
            originStatus: 'conflicted',
            conflictingCountries: ['CN', 'VN'],
            provenance: 'open_catalog',
            sourceUrl: null,
            sourceListingCount: 2,
            verifiedAt: null,
          },
        },
        categorySlug: 'air-purifiers',
        masterProductId: masterId,
        locale: 'en',
        t: tEn,
      })
    );
    assert.ok(
      conflictedWithOpenIdHtml.includes('data-origin-status="conflicted"')
    );
    assert.ok(conflictedWithOpenIdHtml.includes('SKU-CONFLICT'));
    assert.equal(
      conflictedWithOpenIdHtml.includes('Germany (DE)'),
      false,
      'conflicted state must suppress open_catalog identifier single country row'
    );
    assert.equal(
      conflictedWithOpenIdHtml.includes('Manufacturing country on box'),
      false,
      'conflicted state must not render any single Manufacturing country on box row'
    );

    // 3. PDV page wires hasStructuredDisplayOrigin(originProfile) to deduplicate origin_country
    const pdvPageSrc = readFileSync(
      join(TEST_DIR, '../../../app/[locale]/smartphones/[slug]/page.tsx'),
      'utf8'
    );
    assert.ok(
      pdvPageSrc.includes('hasStructuredDisplayOrigin(originProfile)'),
      'PDV page must gate origin_country spec-row deduplication on hasStructuredDisplayOrigin(originProfile)'
    );
    assert.ok(
      pdvPageSrc.includes("excludeKeys: ['origin_country']"),
      'PDV page must omit plain origin_country custom-field row when structured origin is displayed'
    );
  });

  it('deep-links /inspect CTA only for public GTINs and renders populated summary pill strip (DOS/Rate#4714)', () => {
    const tVi = makeTranslator(
      viMessages.productOrigin as Record<string, string>
    );
    const tEn = makeTranslator(
      enMessages.productOrigin as Record<string, string>
    );
    const masterId = '22222222-2222-4222-8222-222222224714';

    // 1. Public GTIN-14 deep-links with ?tab=origin&q=<gtin>
    const gtin14Html = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [
            {
              id: '10000000-0000-4000-8000-000000004714',
              masterProductId: masterId,
              itemId: null,
              identifierType: 'gtin14',
              identifierValue: '18934588012119',
              normalizedValue: '18934588012119',
              marketCode: null,
              gs1PrefixCountry: 'VN',
              countryOfOrigin: 'VN',
              authorizedDistributor: null,
              provenance: 'brand_official',
              sourceUrl: null,
              verifiedAt: null,
            },
          ],
          certifications: [],
        },
        categorySlug: 'smartphones',
        masterProductId: masterId,
        locale: 'vi',
        t: tVi,
      })
    );
    assert.ok(
      gtin14Html.includes('href="/inspect?tab=origin&amp;q=18934588012119"')
    );
    assert.ok(gtin14Html.includes('data-testid="pdv-origin-summary-strip"'));
    assert.ok(gtin14Html.includes('Việt Nam (VN)'));
    assert.equal(
      gtin14Html.includes('data-testid="pdv-origin-summary-certs"'),
      false,
      'zero certifications must not render a certs summary pill'
    );

    // 2. Non-GTIN identifiers (brand_mpn, sku, market_code) and 15-digit IMEI MUST NOT appear in CTA URL
    const nonGtinHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [
            {
              id: '10000000-0000-4000-8000-000000004715',
              masterProductId: masterId,
              itemId: null,
              identifierType: 'brand_mpn',
              identifierValue: 'F2LZN123ABCD',
              normalizedValue: 'F2LZN123ABCD',
              marketCode: 'VN/A',
              gs1PrefixCountry: null,
              countryOfOrigin: null,
              authorizedDistributor: null,
              provenance: 'brand_official',
              sourceUrl: null,
              verifiedAt: null,
            },
            {
              id: '10000000-0000-4000-8000-000000004716',
              masterProductId: masterId,
              itemId: null,
              identifierType: 'ean13',
              identifierValue: '356938035643809', // 15-digit IMEI disguised in ean13 row
              normalizedValue: '356938035643809',
              marketCode: null,
              gs1PrefixCountry: null,
              countryOfOrigin: null,
              authorizedDistributor: null,
              provenance: 'open_catalog',
              sourceUrl: null,
              verifiedAt: null,
            },
          ],
          certifications: [],
          originProfile: {
            masterProductId: masterId,
            countryOfOrigin: null,
            originStatus: 'conflicted',
            conflictingCountries: ['CN', 'VN'],
            provenance: 'open_catalog',
            sourceUrl: null,
            sourceListingCount: 2,
            verifiedAt: null,
          },
        },
        categorySlug: 'smartphones',
        masterProductId: masterId,
        locale: 'en',
        t: tEn,
      })
    );
    assert.ok(nonGtinHtml.includes('href="/inspect?tab=origin"'));
    assert.equal(nonGtinHtml.includes('F2LZN123ABCD&'), false);
    assert.equal(nonGtinHtml.includes('q=F2LZN123ABCD'), false);
    assert.equal(nonGtinHtml.includes('q=356938035643809'), false);
    assert.ok(
      nonGtinHtml.includes('data-testid="pdv-origin-summary-conflicted"')
    );
    assert.equal(
      nonGtinHtml.includes('data-testid="pdv-origin-summary-country"'),
      false
    );
    assert.ok(
      nonGtinHtml.includes('data-testid="pdv-origin-summary-identifiers"')
    );
  });

  it('uses provenance-aware seller-stated labels and neutral single-source wording for open_catalog while preserving box wording for official records (DOS/Rate#5469)', () => {
    const tVi = makeTranslator(
      viMessages.productOrigin as Record<string, string>
    );
    const tEn = makeTranslator(
      enMessages.productOrigin as Record<string, string>
    );
    const masterId = '22222222-2222-4222-8222-222222225469';

    // 1. Standalone open_catalog with sourceListingCount === 1 (vi & en)
    const singleSourceProfile = {
      schemaReady: true,
      identifiers: [],
      certifications: [],
      originProfile: {
        masterProductId: masterId,
        countryOfOrigin: 'US',
        originStatus: 'resolved' as const,
        conflictingCountries: [] as readonly string[],
        provenance: 'open_catalog' as const,
        sourceUrl: 'https://tiki.vn/example-listing',
        sourceListingCount: 1,
        verifiedAt: null,
      },
    };

    const viSingleHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: singleSourceProfile,
        categorySlug: 'monitors',
        masterProductId: masterId,
        locale: 'vi',
        t: tVi,
      })
    );
    assert.ok(viSingleHtml.includes('Nơi sản xuất theo thông tin nơi bán'));
    assert.equal(
      viSingleHtml.includes('Nơi sản xuất trên bao bì'),
      false,
      'open_catalog standalone origin must never claim printed on box (vi)'
    );
    assert.ok(viSingleHtml.includes('Theo thông tin nơi bán'));
    assert.equal(
      viSingleHtml.includes('Đã xác định'),
      false,
      'open_catalog single-source origin must never show Resolved badge (vi)'
    );
    assert.ok(viSingleHtml.includes('data-testid="pdv-origin-single-source"'));
    assert.ok(viSingleHtml.includes('1 nơi bán khai báo'));
    assert.equal(
      viSingleHtml.includes('Số nguồn đồng thuận'),
      false,
      'single-source origin must never show consensus count wording (vi)'
    );

    const enSingleHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: singleSourceProfile,
        categorySlug: 'monitors',
        masterProductId: masterId,
        locale: 'en',
        t: tEn,
      })
    );
    assert.ok(
      enSingleHtml.includes('Manufacturing country, as stated by sellers')
    );
    assert.equal(
      enSingleHtml.includes('Manufacturing country on box'),
      false,
      'open_catalog standalone origin must never claim printed on box (en)'
    );
    assert.ok(enSingleHtml.includes('Seller-stated'));
    assert.equal(
      enSingleHtml.includes('>Resolved<'),
      false,
      'open_catalog single-source origin must never show Resolved badge (en)'
    );
    assert.ok(enSingleHtml.includes('Reported by 1 seller'));
    assert.equal(
      enSingleHtml.includes('Agreeing retail sources'),
      false,
      'single-source origin must never show agreeing retail sources (en)'
    );

    // 2. open_catalog identifier card (without standalone originProfile) must also use seller-stated label
    const openIdentifierProfile = {
      schemaReady: true,
      identifiers: [
        {
          id: '10000000-0000-4000-8000-000000005469',
          masterProductId: masterId,
          itemId: null,
          identifierType: 'ean13' as const,
          identifierValue: '8934563138165',
          normalizedValue: '8934563138165',
          marketCode: null,
          gs1PrefixCountry: 'VN',
          countryOfOrigin: 'CN',
          authorizedDistributor: null,
          provenance: 'open_catalog' as const,
          sourceUrl: null,
          verifiedAt: null,
        },
      ],
      certifications: [],
    };
    const viOpenIdHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: openIdentifierProfile,
        categorySlug: 'monitors',
        masterProductId: masterId,
        locale: 'vi',
        t: tVi,
      })
    );
    assert.ok(viOpenIdHtml.includes('Nơi sản xuất theo thông tin nơi bán'));
    assert.equal(
      viOpenIdHtml.includes('Nơi sản xuất trên bao bì'),
      false,
      'open_catalog identifier card must never claim printed on box (vi)'
    );

    const enOpenIdHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: openIdentifierProfile,
        categorySlug: 'monitors',
        masterProductId: masterId,
        locale: 'en',
        t: tEn,
      })
    );
    assert.ok(
      enOpenIdHtml.includes('Manufacturing country, as stated by sellers')
    );
    assert.equal(
      enOpenIdHtml.includes('Manufacturing country on box'),
      false,
      'open_catalog identifier card must never claim printed on box (en)'
    );

    // 3. brand_official and regulatory_registry standalone records preserve box label + Resolved badge
    for (const provenance of [
      'brand_official',
      'regulatory_registry',
    ] as const) {
      const officialProfile = {
        schemaReady: true,
        identifiers: [],
        certifications: [],
        originProfile: {
          masterProductId: masterId,
          countryOfOrigin: 'JP',
          originStatus: 'resolved' as const,
          conflictingCountries: [] as readonly string[],
          provenance,
          sourceUrl: 'https://official.example/spec',
          sourceListingCount: 0,
          verifiedAt: '2026-12-27T00:00:00Z',
        },
      };
      const viOfficialHtml = renderToStaticMarkup(
        React.createElement(ProductOriginRegulatorySection, {
          profile: officialProfile,
          categorySlug: 'monitors',
          masterProductId: masterId,
          locale: 'vi',
          t: tVi,
        })
      );
      assert.ok(viOfficialHtml.includes('Nơi sản xuất trên bao bì'));
      assert.ok(viOfficialHtml.includes('Đã xác định'));

      const enOfficialHtml = renderToStaticMarkup(
        React.createElement(ProductOriginRegulatorySection, {
          profile: officialProfile,
          categorySlug: 'monitors',
          masterProductId: masterId,
          locale: 'en',
          t: tEn,
        })
      );
      assert.ok(enOfficialHtml.includes('Manufacturing country on box'));
      assert.ok(enOfficialHtml.includes('>Resolved<'));
    }

    // 4. Non-authoritative single-source (e.g. community_verified with sourceListingCount === 1)
    //    must not show Resolved badge or box label
    const communitySingleHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [],
          certifications: [],
          originProfile: {
            masterProductId: masterId,
            countryOfOrigin: 'VN',
            originStatus: 'resolved',
            conflictingCountries: [],
            provenance: 'community_verified',
            sourceUrl: null,
            sourceListingCount: 1,
            verifiedAt: null,
          },
        },
        categorySlug: 'monitors',
        masterProductId: masterId,
        locale: 'en',
        t: tEn,
      })
    );
    assert.ok(communitySingleHtml.includes('Single source'));
    assert.equal(communitySingleHtml.includes('>Resolved<'), false);
    assert.equal(
      communitySingleHtml.includes('Manufacturing country on box'),
      false
    );
  });

  it('stacks section header vertically on mobile while keeping sm+ row alignment and non-collapsing eyebrow pill (DOS/Rate#5646)', () => {
    const tVi = makeTranslator(
      viMessages.productOrigin as Record<string, string>
    );
    const masterId = '22222222-2222-4222-8222-222222225646';

    const checklistHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
        categorySlug: 'monitors',
        masterProductId: masterId,
        locale: 'vi',
        t: tVi,
      })
    );

    const populatedHtml = renderToStaticMarkup(
      React.createElement(ProductOriginRegulatorySection, {
        profile: {
          schemaReady: true,
          identifiers: [],
          certifications: [],
          originProfile: {
            masterProductId: masterId,
            countryOfOrigin: 'CN',
            originStatus: 'resolved',
            conflictingCountries: [],
            provenance: 'open_catalog',
            sourceUrl: 'https://tiki.vn/dell-pro-e2225hm',
            sourceListingCount: 1,
            verifiedAt: null,
          },
        },
        categorySlug: 'monitors',
        masterProductId: masterId,
        locale: 'vi',
        t: tVi,
      })
    );

    for (const [state, html] of [
      ['checklist', checklistHtml],
      ['populated', populatedHtml],
    ] as const) {
      const headerTagMatch = html.match(
        /<div\b[^>]*data-testid="pdv-origin-header"[^>]*>/
      );
      assert.ok(
        headerTagMatch,
        `${state}: must render pdv-origin-header wrapper`
      );
      const headerClassMatch = headerTagMatch[0]!.match(/class="([^"]*)"/);
      assert.ok(
        headerClassMatch,
        `${state}: pdv-origin-header must have a class attribute`
      );
      const headerClasses = headerClassMatch[1]!.split(/\s+/);
      for (const expectedClass of [
        'flex',
        'flex-col',
        'items-start',
        'gap-3',
        'sm:flex-row',
        'sm:items-start',
        'sm:justify-between',
      ]) {
        assert.ok(
          headerClasses.includes(expectedClass),
          `${state}: header must include "${expectedClass}"`
        );
      }
      assert.equal(
        headerClasses.includes('flex-wrap'),
        false,
        `${state}: header must stack with flex-col on mobile instead of side-by-side flex-wrap`
      );

      assert.ok(
        html.includes('class="w-full min-w-0 sm:w-auto sm:flex-1"'),
        `${state}: heading column must span full width on mobile and flex-1 on sm+`
      );

      const eyebrowMatch = html.match(
        /<span\b[^>]*class="([^"]*rate-eyebrow[^"]*)"[^>]*>/
      );
      assert.ok(eyebrowMatch, `${state}: must render rate-eyebrow pill`);
      const eyebrowClasses = eyebrowMatch[1]!.split(/\s+/);
      assert.ok(
        eyebrowClasses.includes('w-fit'),
        `${state}: eyebrow pill must hug text width with w-fit`
      );
      assert.ok(
        eyebrowClasses.includes('max-w-full'),
        `${state}: eyebrow pill must clamp width with max-w-full to prevent horizontal overflow`
      );
      assert.equal(
        eyebrowClasses.includes('block'),
        false,
        `${state}: eyebrow pill must not use block display`
      );

      const ctaTagMatch = html.match(
        /<a\b[^>]*data-testid="pdv-origin-inspect-cta"[^>]*>/
      );
      assert.ok(
        ctaTagMatch,
        `${state}: must render pdv-origin-inspect-cta link`
      );
      const ctaClassMatch = ctaTagMatch[0]!.match(/class="([^"]*)"/);
      assert.ok(
        ctaClassMatch,
        `${state}: pdv-origin-inspect-cta link must have a class attribute`
      );
      assert.ok(
        ctaClassMatch[1]!.split(/\s+/).includes('shrink-0'),
        `${state}: inspect CTA must include shrink-0 so it stays crisp on sm+ desktop`
      );
    }
  });
});
