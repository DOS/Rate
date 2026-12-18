import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeGtinCheckDigit,
  getCategoryRegulatoryChecklist,
  getProductOriginProfile,
  isOriginSchemaMissingError,
  lookupMasterProductByGtin,
  normalizeGtinQuery,
  sanitizeExternalHttpUrl,
} from '../product-origin-profile';
import type { RateSchemaClient } from '../rate-api';

interface MockResponse {
  data: unknown;
  error: unknown;
}

function createMockRateClient(
  responsesByTable: Record<string, MockResponse | (() => MockResponse)>
): RateSchemaClient {
  const makeBuilder = (table: string) => {
    const resolve = (): MockResponse => {
      const entry = responsesByTable[table];
      if (!entry) return { data: [], error: null };
      return typeof entry === 'function' ? entry() : entry;
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      in: () => builder,
      or: () => builder,
      limit: () => builder,
      then: (
        onFulfilled: (val: MockResponse) => unknown,
        onRejected?: (err: unknown) => unknown
      ) => Promise.resolve(resolve()).then(onFulfilled, onRejected),
    };
    return builder;
  };

  return {
    from: (table: string) => makeBuilder(table),
  } as unknown as RateSchemaClient;
}

describe('product-origin-profile (DOS/Rate#4334)', () => {
  it('computes GS1 Mod-10 check digits for EAN-8, UPC-A, EAN-13, and GTIN-14', () => {
    assert.equal(computeGtinCheckDigit('9638507'), 4);
    assert.equal(computeGtinCheckDigit('03600029145'), 2);
    assert.equal(computeGtinCheckDigit('893456313816'), 5);
    assert.equal(computeGtinCheckDigit('1001234567890'), 2);
    assert.equal(computeGtinCheckDigit('12345'), null);
    assert.equal(computeGtinCheckDigit('89345631381A'), null);
  });

  it('accepts valid GTIN/EAN/UPC barcodes and rejects IMEIs, serials, and bad checksums', () => {
    const ean13 = normalizeGtinQuery(' 893-4563-13816-5 ');
    assert.equal(ean13.ok, true);
    if (ean13.ok) {
      assert.equal(ean13.kind, 'ean13');
      assert.equal(ean13.normalized, '8934563138165');
      assert.deepEqual(ean13.candidateNormalizedValues, [
        '8934563138165',
        '08934563138165',
      ]);
    }

    const upca = normalizeGtinQuery('036000291452');
    assert.equal(upca.ok, true);
    if (upca.ok) {
      assert.equal(upca.kind, 'upc_a');
      assert.equal(upca.normalized, '036000291452');
      assert.deepEqual(upca.candidateNormalizedValues, [
        '036000291452',
        '00036000291452',
        '0036000291452',
      ]);
    }

    const gtin14Padded = normalizeGtinQuery('00036000291452');
    assert.equal(gtin14Padded.ok, true);
    if (gtin14Padded.ok) {
      assert.equal(gtin14Padded.kind, 'gtin14');
      assert.deepEqual(gtin14Padded.candidateNormalizedValues, [
        '00036000291452',
        '0036000291452',
        '036000291452',
      ]);
    }

    const ean8 = normalizeGtinQuery('96385074');
    assert.equal(ean8.ok, true);
    if (ean8.ok) assert.equal(ean8.kind, 'ean8');

    const gtin14 = normalizeGtinQuery('10012345678902');
    assert.equal(gtin14.ok, true);
    if (gtin14.ok) assert.equal(gtin14.kind, 'gtin14');

    // Strictly reject 15-digit IMEI and 16-digit IMEISV
    assert.deepEqual(normalizeGtinQuery('356938035643809'), {
      ok: false,
      reason: 'imei_rejected',
    });
    assert.deepEqual(normalizeGtinQuery('IMEI: 356938035643809'), {
      ok: false,
      reason: 'imei_rejected',
    });
    assert.deepEqual(normalizeGtinQuery('3569380356438091'), {
      ok: false,
      reason: 'imei_rejected',
    });

    // Reject serial numbers, wrong lengths, and bad checksums
    assert.deepEqual(normalizeGtinQuery('F2LZN123ABCD'), {
      ok: false,
      reason: 'non_gtin_format',
    });
    assert.deepEqual(normalizeGtinQuery('1234567890'), {
      ok: false,
      reason: 'invalid_length',
    });
    assert.deepEqual(normalizeGtinQuery('8934563138164'), {
      ok: false,
      reason: 'invalid_checksum',
    });
    assert.deepEqual(normalizeGtinQuery(''), {
      ok: false,
      reason: 'empty',
    });
  });

  it('detects missing-relation / schema-cache errors cleanly', () => {
    assert.equal(isOriginSchemaMissingError({ code: 'PGRST205' }), true);
    assert.equal(isOriginSchemaMissingError({ code: '42P01' }), true);
    assert.equal(isOriginSchemaMissingError({ status: 404 }), true);
    assert.equal(
      isOriginSchemaMissingError({
        message:
          'Could not find the table rate.product_identifiers in the schema cache',
      }),
      true
    );
    assert.equal(
      isOriginSchemaMissingError({
        message: 'relation "rate.product_certifications" does not exist',
      }),
      true
    );
    assert.equal(
      isOriginSchemaMissingError({ code: '500', message: 'timeout' }),
      false
    );
    assert.equal(isOriginSchemaMissingError(null), false);
  });

  it('sanitizes external URLs and rejects unsafe schemes or embedded credentials', () => {
    assert.equal(
      sanitizeExternalHttpUrl('https://nghidinh15.vfa.gov.vn/lookup?id=1'),
      'https://nghidinh15.vfa.gov.vn/lookup?id=1'
    );
    assert.equal(sanitizeExternalHttpUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeExternalHttpUrl('data:text/html,hi'), null);
    assert.equal(
      sanitizeExternalHttpUrl('https://user:pass@example.com/path'),
      null
    );
  });

  it('degrades gracefully on PGRST205 / 42P01 pre-rollout missing tables', async () => {
    const missingClient = createMockRateClient({
      product_identifiers: {
        data: null,
        error: { code: 'PGRST205', message: 'table missing from schema cache' },
      },
      product_certifications: {
        data: null,
        error: { code: '42P01', message: 'relation does not exist' },
      },
    });

    const profile = await getProductOriginProfile({
      masterProductId: '22222222-2222-4222-8222-222222222221',
      client: missingClient,
    });
    assert.deepEqual(profile, {
      identifiers: [],
      certifications: [],
      schemaReady: false,
    });

    const lookup = await lookupMasterProductByGtin('8934563138165', {
      client: missingClient,
    });
    assert.deepEqual(lookup, {
      matched: false,
      schemaReady: false,
      gtin: '8934563138165',
      gtinKind: 'ean13',
      match: null,
    });
  });

  it('normalizes, sorts by provenance, and strips unsafe URLs when DB rows exist', async () => {
    const client = createMockRateClient({
      product_identifiers: {
        data: [
          {
            id: '10000000-0000-4000-8000-000000000001',
            master_product_id: '22222222-2222-4222-8222-222222222221',
            item_id: null,
            identifier_type: 'ean13',
            identifier_value: '8934563138165',
            normalized_value: '8934563138165',
            market_code: 'VN/A',
            gs1_prefix_country: 'VN',
            country_of_origin: 'CN',
            authorized_distributor: 'Apple Vietnam LLC',
            provenance: 'open_catalog',
            source_url: 'javascript:alert(1)',
            verified_at: null,
          },
          {
            id: '10000000-0000-4000-8000-000000000002',
            master_product_id: '22222222-2222-4222-8222-222222222221',
            item_id: null,
            identifier_type: 'brand_mpn',
            identifier_value: 'MYWV3VN/A',
            normalized_value: 'MYWV3VN/A',
            market_code: 'VN/A',
            gs1_prefix_country: null,
            country_of_origin: 'CN',
            authorized_distributor: 'Apple Vietnam LLC',
            provenance: 'brand_official',
            source_url: 'https://www.apple.com/vn/',
            verified_at: '2026-12-18T00:00:00Z',
          },
        ],
        error: null,
      },
      product_certifications: {
        data: [
          {
            id: '20000000-0000-4000-8000-000000000001',
            master_product_id: '22222222-2222-4222-8222-222222222221',
            item_id: null,
            cert_type: 'vn_cr_ict',
            cert_number: 'A0123456789',
            issuing_authority: 'VNTA (MIC Vietnam)',
            holder_name: 'Apple Vietnam LLC',
            holder_business_id: null,
            issued_at: '2026-09-10',
            expires_at: '2029-09-10',
            vietnamese_sub_label_required: true,
            official_lookup_url: 'https://vnta.gov.vn/lookup',
            verification_status: 'authority_matched',
            provenance: 'regulatory_registry',
            notes: null,
          },
          {
            id: '20000000-0000-4000-8000-000000000002',
            master_product_id: '22222222-2222-4222-8222-222222222221',
            item_id: null,
            cert_type: 'vn_attp_dksp',
            cert_number: '1234/2020/DKSP',
            issuing_authority: 'VFA (MOH Vietnam)',
            holder_name: null,
            holder_business_id: null,
            issued_at: '2020-01-01',
            expires_at: '2022-01-01',
            vietnamese_sub_label_required: true,
            official_lookup_url: null,
            verification_status: 'authority_matched',
            provenance: 'open_catalog',
            notes: null,
          },
          {
            id: '20000000-0000-4000-8000-000000000003',
            master_product_id: '22222222-2222-4222-8222-222222222221',
            item_id: null,
            cert_type: 'vn_cbmp',
            cert_number: '9999/2021/CBMP',
            issuing_authority: 'DAV (MOH Vietnam)',
            holder_name: null,
            holder_business_id: null,
            issued_at: '2021-01-01',
            expires_at: '2022-01-01',
            vietnamese_sub_label_required: false,
            official_lookup_url: null,
            verification_status: 'revoked',
            provenance: 'open_catalog',
            notes: null,
          },
        ],
        error: null,
      },
    });

    const profile = await getProductOriginProfile({
      masterProductId: '22222222-2222-4222-8222-222222222221',
      client,
    });
    assert.equal(profile.schemaReady, true);
    assert.equal(profile.identifiers.length, 2);
    // brand_official must sort ahead of open_catalog
    assert.equal(profile.identifiers[0]?.provenance, 'brand_official');
    assert.equal(
      profile.identifiers[0]?.sourceUrl,
      'https://www.apple.com/vn/'
    );
    // javascript: URL stripped
    assert.equal(profile.identifiers[1]?.sourceUrl, null);
    assert.equal(profile.identifiers[1]?.gs1PrefixCountry, 'VN');
    assert.equal(profile.identifiers[1]?.countryOfOrigin, 'CN');

    assert.equal(profile.certifications.length, 3);
    assert.equal(profile.certifications[0]?.certType, 'vn_cr_ict');
    assert.equal(
      profile.certifications[0]?.verificationStatus,
      'authority_matched'
    );
    assert.equal(profile.certifications[0]?.vietnameseSubLabelRequired, true);
    // Past expires_at automatically downgrades authority_matched -> expired
    const expiredCert = profile.certifications.find(
      (c) => c.id === '20000000-0000-4000-8000-000000000002'
    );
    assert.equal(expiredCert?.verificationStatus, 'expired');
    // Revoked stays revoked even when expires_at is in the past
    const revokedCert = profile.certifications.find(
      (c) => c.id === '20000000-0000-4000-8000-000000000003'
    );
    assert.equal(revokedCert?.verificationStatus, 'revoked');
  });

  it('returns 5-star ratings only on GTIN catalog matches', async () => {
    const client = createMockRateClient({
      product_identifiers: {
        data: [
          {
            id: '10000000-0000-4000-8000-000000000010',
            master_product_id: '22222222-2222-4222-8222-222222222221',
            item_id: null,
            identifier_type: 'ean13',
            identifier_value: '8934563138165',
            normalized_value: '8934563138165',
            market_code: 'VN/A',
            gs1_prefix_country: 'VN',
            country_of_origin: 'VN',
            authorized_distributor: 'Official VN',
            provenance: 'brand_official',
            source_url: null,
            verified_at: null,
          },
        ],
        error: null,
      },
      master_products: {
        data: [
          {
            id: '22222222-2222-4222-8222-222222222221',
            slug: 'iphone-16-pro-max-256gb',
            name: 'iPhone 16 Pro Max 256GB',
            brand: 'Apple',
            model: 'iPhone 16 Pro Max',
            category_id: null,
            status: 'published',
            rating_score: 4.7,
            user_rating_weighted: 4.7,
            average_rating: 4.7,
            expert_rating: 8.4,
            total_reviews: 42,
            authentic_review_count: 38,
            min_price: 28990000,
            metadata: { category_slug: 'smartphones' },
            specifications: { category_slug: 'smartphones' },
          },
        ],
        error: null,
      },
      product_certifications: {
        data: [],
        error: null,
      },
    });

    const result = await lookupMasterProductByGtin('8934563138165', { client });
    assert.ok(result && result.matched);
    assert.equal(result.match.slug, 'iphone-16-pro-max-256gb');
    assert.equal(result.match.href, '/smartphones/iphone-16-pro-max-256gb');
    assert.equal(result.match.userRating5, 4.7);
    // Stored 8.4 on 10-point scale MUST be exposed as 4.2 on 5-star scale
    assert.equal(result.match.expertRating5, 4.2);
    assert.equal(result.match.totalReviews, 38);
    assert.equal(result.match.minPriceVnd, 28990000);
  });

  it('maps each product category to the right Vietnam regulatory checklist profile', () => {
    assert.equal(
      getCategoryRegulatoryChecklist('smartphones').profileKey,
      'electronics'
    );
    assert.equal(
      getCategoryRegulatoryChecklist('air-conditioners').profileKey,
      'appliances'
    );
    assert.equal(
      getCategoryRegulatoryChecklist('supplements').profileKey,
      'supplements'
    );
    assert.equal(
      getCategoryRegulatoryChecklist('cosmetics').profileKey,
      'cosmetics'
    );
    assert.equal(
      getCategoryRegulatoryChecklist('mother-baby').profileKey,
      'mother_baby'
    );
    assert.equal(
      getCategoryRegulatoryChecklist('unknown-category').profileKey,
      'general'
    );
    assert.equal(getCategoryRegulatoryChecklist(null).profileKey, 'general');
  });
});
