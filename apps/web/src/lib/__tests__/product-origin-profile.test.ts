import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  DEFAULT_DOS_CHAIN_ID,
  EMPTY_PRODUCT_ORIGIN_PROFILE,
  MAX_CERTIFICATIONS_PER_PRODUCT,
  ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS,
  PRODUCT_ORIGIN_CACHE_REVALIDATE_SEC,
  computeGtinCheckDigit,
  formatOriginCountryLabel,
  getCategoryRegulatoryChecklist,
  getProductOriginProfile,
  hasStructuredDisplayOrigin,
  isOriginSchemaMissingError,
  lookupMasterProductByGtin,
  normalizeGtinQuery,
  normalizeOriginProfileRow,
  resetOriginSchemaCacheForTests,
  resolveCanonicalDisplayOrigin,
  resolveTargetDosChainId,
  sanitizeExternalHttpUrl,
  selectLatestAttestationSummary,
  type ProductIdentifierRecord,
  type StandaloneOriginProfileRecord,
} from '../product-origin-profile';
import {
  RATE_CACHE_TAGS,
  productCacheTag,
  type withRateDataCache,
} from '../../server/rate/cache-tags';
import { resetRateClientForTests, type RateSchemaClient } from '../rate-api';

interface MockResponse {
  data: unknown;
  error: unknown;
}

interface MockRateClientOptions {
  readonly onFrom?: (table: string) => void;
  readonly onEq?: (table: string, column: string, value: unknown) => void;
  readonly onIn?: (table: string, column: string, values: unknown[]) => void;
  readonly onOrder?: (table: string, column: string, options?: unknown) => void;
  readonly onLimit?: (table: string, count: number) => void;
}

function createMockRateClient(
  responsesByTable: Record<
    string,
    MockResponse | (() => MockResponse | Promise<MockResponse>)
  >,
  hooks?: MockRateClientOptions
): RateSchemaClient {
  const makeBuilder = (table: string) => {
    hooks?.onFrom?.(table);
    const resolve = (): MockResponse | Promise<MockResponse> => {
      const entry = responsesByTable[table];
      if (!entry) return { data: [], error: null };
      return typeof entry === 'function' ? entry() : entry;
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        hooks?.onEq?.(table, column, value);
        return builder;
      },
      in: (column: string, values: unknown[]) => {
        hooks?.onIn?.(table, column, values);
        return builder;
      },
      or: () => builder,
      order: (column: string, options?: unknown) => {
        hooks?.onOrder?.(table, column, options);
        return builder;
      },
      limit: (count: number) => {
        hooks?.onLimit?.(table, count);
        return builder;
      },
      then: (
        onFulfilled: (val: MockResponse) => unknown,
        onRejected?: (err: unknown) => unknown
      ) =>
        Promise.resolve()
          .then(() => resolve())
          .then(onFulfilled, onRejected),
    };
    return builder;
  };

  return {
    from: (table: string) => makeBuilder(table),
  } as unknown as RateSchemaClient;
}

async function captureConsoleErrors<T>(
  fn: () => Promise<T>
): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    const result = await fn();
    return { result, lines };
  } finally {
    console.error = origError;
  }
}

describe('product-origin-profile (DOS/Rate#4334)', () => {
  beforeEach(() => {
    resetOriginSchemaCacheForTests();
  });

  afterEach(() => {
    resetOriginSchemaCacheForTests();
  });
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
    if (ean8.ok) {
      assert.equal(ean8.kind, 'ean8');
      assert.deepEqual(ean8.candidateNormalizedValues, [
        '96385074',
        '000096385074',
        '0000096385074',
        '00000096385074',
      ]);
    }

    const gtin14Ean8Padded = normalizeGtinQuery('00000096385074');
    assert.equal(gtin14Ean8Padded.ok, true);
    if (gtin14Ean8Padded.ok) {
      assert.equal(gtin14Ean8Padded.kind, 'gtin14');
      assert.equal(
        gtin14Ean8Padded.candidateNormalizedValues.includes('00000096385074'),
        true
      );
      assert.equal(
        gtin14Ean8Padded.candidateNormalizedValues.includes('96385074'),
        true
      );
    }

    // Zero-padded UPC-A (12 digits) and EAN-13 (13 digits) wrapping an EAN-8
    // MUST also include the 8-digit EAN-8 candidate (DOS/Rate#4349)
    const upcaEan8Padded = normalizeGtinQuery('000096385074');
    assert.equal(upcaEan8Padded.ok, true);
    if (upcaEan8Padded.ok) {
      assert.equal(upcaEan8Padded.kind, 'upc_a');
      assert.equal(
        upcaEan8Padded.candidateNormalizedValues.includes('96385074'),
        true
      );
      assert.equal(
        upcaEan8Padded.candidateNormalizedValues.includes('00000096385074'),
        true
      );
    }

    const ean13Ean8Padded = normalizeGtinQuery('0000096385074');
    assert.equal(ean13Ean8Padded.ok, true);
    if (ean13Ean8Padded.ok) {
      assert.equal(ean13Ean8Padded.kind, 'ean13');
      assert.equal(
        ean13Ean8Padded.candidateNormalizedValues.includes('96385074'),
        true
      );
      assert.equal(
        ean13Ean8Padded.candidateNormalizedValues.includes('00000096385074'),
        true
      );
    }

    // Non-000000-prefixed UPC-A / EAN-13 / GTIN-14 must NOT expand to an 8-digit EAN-8 form
    const upcaNonEan8 = normalizeGtinQuery('000196385073');
    assert.equal(upcaNonEan8.ok, true);
    if (upcaNonEan8.ok) {
      assert.equal(upcaNonEan8.kind, 'upc_a');
      assert.equal(
        upcaNonEan8.candidateNormalizedValues.includes('96385073'),
        false
      );
    }

    const ean13NonEan8 = normalizeGtinQuery('0000196385073');
    assert.equal(ean13NonEan8.ok, true);
    if (ean13NonEan8.ok) {
      assert.equal(ean13NonEan8.kind, 'ean13');
      assert.equal(
        ean13NonEan8.candidateNormalizedValues.includes('96385073'),
        false
      );
    }

    // GTIN-14 not starting with 000000 must NOT expand to an 8-digit EAN-8 form
    const gtin14NonEan8 = normalizeGtinQuery('00000196385073');
    assert.equal(gtin14NonEan8.ok, true);
    if (gtin14NonEan8.ok) {
      assert.equal(gtin14NonEan8.kind, 'gtin14');
      assert.equal(
        gtin14NonEan8.candidateNormalizedValues.includes('96385073'),
        false
      );
    }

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

  it('detects only genuine missing-relation errors and rejects column-drift or generic 404 errors', () => {
    assert.equal(isOriginSchemaMissingError({ code: 'PGRST205' }), true);
    assert.equal(isOriginSchemaMissingError({ code: '42P01' }), true);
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
    // Column-drift errors (42703 / PGRST204) must NOT be classified as missing tables
    assert.equal(
      isOriginSchemaMissingError({
        code: '42703',
        message: 'column product_identifiers.market_code does not exist',
      }),
      false
    );
    assert.equal(
      isOriginSchemaMissingError({
        code: '42703',
        message:
          'column "market_code" of relation "product_identifiers" does not exist',
      }),
      false
    );
    assert.equal(
      isOriginSchemaMissingError({
        message: 'column "market_code" does not exist',
      }),
      false
    );
    assert.equal(
      isOriginSchemaMissingError({
        message:
          'column "market_code" of relation "product_identifiers" does not exist',
      }),
      false
    );
    assert.equal(
      isOriginSchemaMissingError({
        code: 'PGRST204',
        message:
          "Could not find the 'market_code' column of 'product_identifiers' in the schema cache",
      }),
      false
    );
    assert.equal(
      isOriginSchemaMissingError({
        message: 'schema cache reload failed',
      }),
      false
    );
    assert.equal(isOriginSchemaMissingError({ status: 404 }), false);
    assert.equal(isOriginSchemaMissingError({ code: '404' }), false);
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
      attestation: null,
      originProfile: null,
      schemaReady: false,
    });

    // Reset shared missing-schema TTL so the cold-cache lookup hits missingClient
    // and emits the structured warn log tested below.
    resetOriginSchemaCacheForTests();

    const { result: lookup, lines: lookupWarnLines } =
      await captureConsoleErrors(() =>
        lookupMasterProductByGtin('8934563138165', {
          client: missingClient,
        })
      );
    assert.deepEqual(lookup, {
      matched: false,
      schemaReady: false,
      gtin: '8934563138165',
      gtinKind: 'ean13',
      match: null,
    });
    // Degrading with schemaReady: false in lookupMasterProductByGtin MUST emit a warn log
    assert.equal(lookupWarnLines.length, 1);
    const parsedWarn = JSON.parse(lookupWarnLines[0]!) as {
      level: string;
      scope: string;
      msg: string;
      gtinKind?: string;
      error?: { code?: string };
    };
    assert.equal(parsedWarn.level, 'warn');
    assert.equal(parsedWarn.scope, 'lib.product-origin-profile');
    assert.equal(
      parsedWarn.msg,
      'lookupMasterProductByGtin origin schema unavailable'
    );
    assert.equal(parsedWarn.gtinKind, 'ean13');
    assert.equal(parsedWarn.error?.code, 'PGRST205');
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
            merchant_count: 6,
            thumbnail: 'https://cdn.rate.vn/products/iphone-16-pro-max.webp',
            images: null,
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
    assert.equal(
      result.match.thumbnailUrl,
      'https://cdn.rate.vn/products/iphone-16-pro-max.webp'
    );
    assert.equal(result.match.userRating5, 4.7);
    // Stored 8.4 on 10-point scale MUST be exposed as 4.2 on 5-star scale
    assert.equal(result.match.expertRating5, 4.2);
    assert.equal(result.match.totalReviews, 38);
    assert.equal(result.match.minPriceVnd, 28990000);
    assert.equal(result.match.merchantCount, 6);
  });

  it('populates sanitized thumbnailUrl and merchantCount from row/images/metadata and drops unsafe URLs (DOS/Rate#4349)', async () => {
    const baseIdentifier = {
      id: '10000000-0000-4000-8000-000000000019',
      master_product_id: '22222222-2222-4222-8222-222222222219',
      item_id: null,
      identifier_type: 'ean13',
      identifier_value: '8934563138165',
      normalized_value: '8934563138165',
      market_code: null,
      gs1_prefix_country: 'VN',
      country_of_origin: 'VN',
      authorized_distributor: null,
      provenance: 'brand_official',
      source_url: null,
      verified_at: null,
    };

    const makeLookupClient = (masterOverrides: Record<string, unknown>) =>
      createMockRateClient({
        product_identifiers: { data: [baseIdentifier], error: null },
        master_products: {
          data: [
            {
              id: '22222222-2222-4222-8222-222222222219',
              slug: 'test-product',
              name: 'Test Product',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              thumbnail: null,
              images: null,
              rating_score: 4.5,
              user_rating_weighted: 4.5,
              average_rating: 4.5,
              expert_rating: null,
              total_reviews: 4,
              authentic_review_count: 4,
              min_price: 500000,
              merchant_count: null,
              metadata: { category_slug: 'smartphones' },
              specifications: null,
              ...masterOverrides,
            },
          ],
          error: null,
        },
        product_certifications: { data: [], error: null },
      });

    // 1. Unsafe thumbnail drops to null when no valid fallback exists
    for (const unsafeUrl of [
      'javascript:alert(1)',
      'data:image/svg+xml,<svg onload=alert(1)>',
      '//evil.example/phish.png',
      '/../etc/passwd',
      '/%2e%2e/etc/passwd',
      '/%2E%2E%2Fsecret.png',
      '/%2f/evil.example/phish.png',
      'https://user:pass@cdn.example.com/img.png',
      'ftp://cdn.example.com/img.png',
    ]) {
      const res = await lookupMasterProductByGtin('8934563138165', {
        client: makeLookupClient({ thumbnail: unsafeUrl, merchant_count: 0 }),
      });
      assert.ok(res && res.matched);
      assert.equal(res.match.thumbnailUrl, null, `must reject ${unsafeUrl}`);
      assert.equal(res.match.merchantCount, null);
    }

    // 2. Falls back from unsafe thumbnail to first valid images[] entry
    const fromImages = await lookupMasterProductByGtin('8934563138165', {
      client: makeLookupClient({
        thumbnail: 'javascript:alert(1)',
        images: [
          'data:text/html,bad',
          'http://cdn.rate.vn/products/fallback.jpg',
        ],
        merchant_count: 3,
      }),
    });
    assert.ok(fromImages && fromImages.matched);
    assert.equal(
      fromImages.match.thumbnailUrl,
      'http://cdn.rate.vn/products/fallback.jpg'
    );
    assert.equal(fromImages.match.merchantCount, 3);

    // 3. Falls back to metadata thumbnail_url and metadata merchant_count when columns are null
    const fromMetadata = await lookupMasterProductByGtin('8934563138165', {
      client: makeLookupClient({
        thumbnail: null,
        images: [],
        merchant_count: null,
        metadata: {
          category_slug: 'smartphones',
          thumbnail_url: 'https://cdn.rate.vn/meta/thumb.webp',
          merchant_count: 9,
        },
      }),
    });
    assert.ok(fromMetadata && fromMetadata.matched);
    assert.equal(
      fromMetadata.match.thumbnailUrl,
      'https://cdn.rate.vn/meta/thumb.webp'
    );
    assert.equal(fromMetadata.match.merchantCount, 9);

    // 4. Authoritative merchant_count: 0 must NOT resurrect stale metadata.merchant_count
    const zeroLiveMerchants = await lookupMasterProductByGtin('8934563138165', {
      client: makeLookupClient({
        thumbnail: '/img/devices/test-product.jpg',
        merchant_count: 0,
        metadata: {
          category_slug: 'smartphones',
          merchant_count: 7,
        },
      }),
    });
    assert.ok(zeroLiveMerchants && zeroLiveMerchants.matched);
    assert.equal(
      zeroLiveMerchants.match.thumbnailUrl,
      '/img/devices/test-product.jpg'
    );
    assert.equal(zeroLiveMerchants.match.merchantCount, null);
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

  it('matches EAN-8 queries against GTIN-14 padded rows and vice versa (DOS/Rate#4343)', async () => {
    const queriedValues: unknown[][] = [];
    const client = createMockRateClient(
      {
        product_identifiers: {
          data: [
            {
              id: '10000000-0000-4000-8000-000000000088',
              master_product_id: '22222222-2222-4222-8222-222222222288',
              item_id: null,
              identifier_type: 'gtin14',
              identifier_value: '00000096385074',
              normalized_value: '00000096385074',
              market_code: null,
              gs1_prefix_country: null,
              country_of_origin: 'VN',
              authorized_distributor: null,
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
              id: '22222222-2222-4222-8222-222222222288',
              slug: 'compact-snack-pack',
              name: 'Compact Snack Pack',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.5,
              user_rating_weighted: 4.5,
              average_rating: 4.5,
              expert_rating: null,
              total_reviews: 5,
              authentic_review_count: 5,
              min_price: 25000,
              metadata: { category_slug: 'supplements' },
              specifications: null,
            },
          ],
          error: null,
        },
        product_certifications: { data: [], error: null },
      },
      {
        onIn: (table, column, values) => {
          if (
            table === 'product_identifiers' &&
            column === 'normalized_value'
          ) {
            queriedValues.push(values);
          }
        },
      }
    );

    const fromEan8 = await lookupMasterProductByGtin('96385074', { client });
    assert.ok(fromEan8 && fromEan8.matched);
    assert.equal(fromEan8.gtinKind, 'ean8');
    assert.equal(fromEan8.match.slug, 'compact-snack-pack');
    assert.deepEqual(queriedValues[0], [
      '96385074',
      '000096385074',
      '0000096385074',
      '00000096385074',
    ]);

    const fromGtin14 = await lookupMasterProductByGtin('00000096385074', {
      client,
    });
    assert.ok(fromGtin14 && fromGtin14.matched);
    assert.equal(fromGtin14.gtinKind, 'gtin14');
    assert.equal(queriedValues[1]?.includes('96385074'), true);
    assert.equal(queriedValues[1]?.includes('00000096385074'), true);

    // Zero-padded UPC-A and EAN-13 queries also expand to the 8-digit EAN-8 candidate
    const fromPaddedUpca = await lookupMasterProductByGtin('000096385074', {
      client,
    });
    assert.ok(fromPaddedUpca && fromPaddedUpca.matched);
    assert.equal(fromPaddedUpca.gtinKind, 'upc_a');
    assert.equal(queriedValues[2]?.includes('96385074'), true);

    const fromPaddedEan13 = await lookupMasterProductByGtin('0000096385074', {
      client,
    });
    assert.ok(fromPaddedEan13 && fromPaddedEan13.matched);
    assert.equal(fromPaddedEan13.gtinKind, 'ean13');
    assert.equal(queriedValues[3]?.includes('96385074'), true);
  });

  it('does not treat 42703 column-drift errors as missing tables and logs structured errors (DOS/Rate#4349)', async () => {
    const columnDriftClient = createMockRateClient({
      product_identifiers: {
        data: null,
        error: {
          code: '42703',
          message: 'column product_identifiers.market_code does not exist',
        },
      },
      product_certifications: { data: [], error: null },
    });

    // 1. getProductOriginProfile logs error and does NOT trip missing-schema TTL
    const { result: driftProfile, lines: profileErrorLines } =
      await captureConsoleErrors(() =>
        getProductOriginProfile({
          masterProductId: '22222222-2222-4222-8222-222222222221',
          client: columnDriftClient,
        })
      );
    assert.deepEqual(driftProfile, {
      identifiers: [],
      certifications: [],
      attestation: null,
      originProfile: null,
      schemaReady: false,
    });
    assert.equal(profileErrorLines.length, 1);
    const parsedProfileErr = JSON.parse(profileErrorLines[0]!) as {
      level: string;
      msg: string;
      identifiersError?: { code?: string };
    };
    assert.equal(parsedProfileErr.level, 'error');
    assert.equal(parsedProfileErr.msg, 'getProductOriginProfile query failed');
    assert.equal(parsedProfileErr.identifiersError?.code, '42703');

    // Verify missing-schema TTL was NOT activated by 42703
    let probeCalls = 0;
    const healthyClient = createMockRateClient(
      {
        product_identifiers: { data: [], error: null },
        product_certifications: { data: [], error: null },
      },
      {
        onFrom: () => {
          probeCalls += 1;
        },
      }
    );
    const afterDrift = await getProductOriginProfile({
      masterProductId: '22222222-2222-4222-8222-222222222221',
      client: healthyClient,
    });
    assert.equal(probeCalls, 4);
    assert.equal(afterDrift.schemaReady, true);

    // 2. lookupMasterProductByGtin logs error and rejects instead of returning schemaReady: false
    const { lines: lookupErrorLines } = await captureConsoleErrors(async () => {
      await assert.rejects(
        () =>
          lookupMasterProductByGtin('8934563138165', {
            client: columnDriftClient,
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          (err as { code?: string }).code === '42703'
      );
    });
    assert.equal(lookupErrorLines.length, 1);
    const parsedLookupErr = JSON.parse(lookupErrorLines[0]!) as {
      level: string;
      msg: string;
      error?: { code?: string };
    };
    assert.equal(parsedLookupErr.level, 'error');
    assert.equal(parsedLookupErr.msg, 'lookupMasterProductByGtin query failed');
    assert.equal(parsedLookupErr.error?.code, '42703');

    // 3. Thrown genuine missing-relation error in lookupMasterProductByGtin logs warn and degrades
    const throwingMissingClient = createMockRateClient({
      product_identifiers: () => {
        throw {
          code: '42P01',
          message: 'relation "rate.product_identifiers" does not exist',
        };
      },
    });
    const { result: thrownMissing, lines: thrownWarnLines } =
      await captureConsoleErrors(() =>
        lookupMasterProductByGtin('8934563138165', {
          client: throwingMissingClient,
        })
      );
    assert.deepEqual(thrownMissing, {
      matched: false,
      schemaReady: false,
      gtin: '8934563138165',
      gtinKind: 'ean13',
      match: null,
    });
    assert.equal(thrownWarnLines.length, 1);
    const parsedThrownWarn = JSON.parse(thrownWarnLines[0]!) as {
      level: string;
      msg: string;
      error?: { code?: string };
    };
    assert.equal(parsedThrownWarn.level, 'warn');
    assert.equal(
      parsedThrownWarn.msg,
      'lookupMasterProductByGtin origin schema unavailable'
    );
    assert.equal(parsedThrownWarn.error?.code, '42P01');
  });

  it('logs unexpected DB errors via createLogger and degrades with schemaReady: false without tripping missing-schema TTL', async () => {
    let fromCalls = 0;
    const rlsClient = createMockRateClient(
      {
        product_identifiers: {
          data: null,
          error: {
            code: '42501',
            message: 'permission denied for table product_identifiers',
          },
        },
        product_certifications: { data: [], error: null },
      },
      {
        onFrom: () => {
          fromCalls += 1;
        },
      }
    );

    const { result: rlsProfile, lines: rlsLines } = await captureConsoleErrors(
      () =>
        getProductOriginProfile({
          masterProductId: '22222222-2222-4222-8222-222222222221',
          client: rlsClient,
        })
    );

    assert.deepEqual(rlsProfile, {
      identifiers: [],
      certifications: [],
      attestation: null,
      originProfile: null,
      schemaReady: false,
    });
    assert.equal(fromCalls, 4);
    assert.equal(rlsLines.length, 1);
    const parsedRls = JSON.parse(rlsLines[0]!) as {
      level: string;
      scope: string;
      msg: string;
      identifiersError?: { code?: string };
    };
    assert.equal(parsedRls.level, 'error');
    assert.equal(parsedRls.scope, 'lib.product-origin-profile');
    assert.equal(parsedRls.msg, 'getProductOriginProfile query failed');
    assert.equal(parsedRls.identifiersError?.code, '42501');

    // Non-missing DB error must NOT activate the 60s missing-schema TTL cache
    let healthyCalls = 0;
    const healthyClient = createMockRateClient(
      {
        product_identifiers: { data: [], error: null },
        product_certifications: { data: [], error: null },
      },
      {
        onFrom: () => {
          healthyCalls += 1;
        },
      }
    );
    const recovered = await getProductOriginProfile({
      masterProductId: '22222222-2222-4222-8222-222222222221',
      client: healthyClient,
    });
    assert.equal(healthyCalls, 4);
    assert.equal(recovered.schemaReady, true);

    // Thrown unexpected error also logs and degrades to schemaReady: false
    const throwingClient = createMockRateClient({
      product_identifiers: () => {
        throw new Error('ECONNRESET upstream');
      },
      product_certifications: { data: [], error: null },
    });
    const { result: thrownProfile, lines: thrownLines } =
      await captureConsoleErrors(() =>
        getProductOriginProfile({
          masterProductId: '22222222-2222-4222-8222-222222222221',
          client: throwingClient,
        })
      );
    assert.deepEqual(thrownProfile, {
      identifiers: [],
      certifications: [],
      attestation: null,
      originProfile: null,
      schemaReady: false,
    });
    assert.equal(thrownLines.length, 1);
    const parsedThrown = JSON.parse(thrownLines[0]!) as {
      level: string;
      scope: string;
      msg: string;
      error?: { message?: string };
    };
    assert.equal(parsedThrown.level, 'error');
    assert.equal(parsedThrown.scope, 'lib.product-origin-profile');
    assert.equal(parsedThrown.msg, 'getProductOriginProfile unexpected error');
    assert.equal(parsedThrown.error?.message, 'ECONNRESET upstream');
  });

  it('logs unexpected DB errors in lookupMasterProductByGtin for both primary and certification queries', async () => {
    const failingIdClient = createMockRateClient({
      product_identifiers: {
        data: null,
        error: { code: '57014', message: 'statement timeout' },
      },
    });
    const { lines: primaryLines } = await captureConsoleErrors(async () => {
      await assert.rejects(
        () =>
          lookupMasterProductByGtin('8934563138165', {
            client: failingIdClient,
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          (err as { code?: string }).code === '57014'
      );
    });
    assert.equal(primaryLines.length, 1);
    const parsedPrimary = JSON.parse(primaryLines[0]!) as {
      level: string;
      scope: string;
      msg: string;
      error?: { code?: string };
    };
    assert.equal(parsedPrimary.level, 'error');
    assert.equal(parsedPrimary.scope, 'lib.product-origin-profile');
    assert.equal(parsedPrimary.msg, 'lookupMasterProductByGtin query failed');
    assert.equal(parsedPrimary.error?.code, '57014');

    const failingCertClient = createMockRateClient({
      product_identifiers: {
        data: [
          {
            id: '10000000-0000-4000-8000-000000000077',
            master_product_id: '22222222-2222-4222-8222-222222222277',
            item_id: null,
            identifier_type: 'ean13',
            identifier_value: '8934563138165',
            normalized_value: '8934563138165',
            market_code: null,
            gs1_prefix_country: 'VN',
            country_of_origin: 'VN',
            authorized_distributor: null,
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
            id: '22222222-2222-4222-8222-222222222277',
            slug: 'sample-product',
            name: 'Sample Product',
            brand: 'RateBrand',
            model: null,
            category_id: null,
            status: 'published',
            rating_score: 4.4,
            user_rating_weighted: 4.4,
            average_rating: 4.4,
            expert_rating: null,
            total_reviews: 10,
            authentic_review_count: 10,
            min_price: 100000,
            metadata: { category_slug: 'smartphones' },
            specifications: null,
          },
        ],
        error: null,
      },
      product_certifications: {
        data: null,
        error: { code: '42501', message: 'permission denied' },
      },
    });
    const { result: certWarnRes, lines: certWarnLines } =
      await captureConsoleErrors(() =>
        lookupMasterProductByGtin('8934563138165', {
          client: failingCertClient,
        })
      );
    assert.ok(certWarnRes && certWarnRes.matched);
    assert.deepEqual(certWarnRes.match.certifications, []);
    assert.equal(certWarnLines.length, 1);
    const parsedWarn = JSON.parse(certWarnLines[0]!) as {
      level: string;
      scope: string;
      msg: string;
      error?: { code?: string };
    };
    assert.equal(parsedWarn.level, 'warn');
    assert.equal(parsedWarn.scope, 'lib.product-origin-profile');
    assert.equal(
      parsedWarn.msg,
      'lookupMasterProductByGtin certifications query failed'
    );
    assert.equal(parsedWarn.error?.code, '42501');
  });

  it('caches PGRST205 missing-schema state for 60s TTL, resumes after expiry, and supports resetOriginSchemaCacheForTests', async () => {
    let fakeNow = 1_700_000_000_000;
    const origDateNow = Date.now;
    Date.now = () => fakeNow;

    try {
      let queryCount = 0;
      let schemaDeployed = false;

      const dynamicClient = createMockRateClient(
        {
          product_identifiers: () =>
            schemaDeployed
              ? {
                  data: [
                    {
                      id: '10000000-0000-4000-8000-000000000055',
                      master_product_id: '22222222-2222-4222-8222-222222222221',
                      item_id: null,
                      identifier_type: 'ean8',
                      identifier_value: '96385074',
                      normalized_value: '96385074',
                      market_code: null,
                      gs1_prefix_country: null,
                      country_of_origin: 'VN',
                      authorized_distributor: null,
                      provenance: 'brand_official',
                      source_url: null,
                      verified_at: null,
                    },
                  ],
                  error: null,
                }
              : {
                  data: null,
                  error: {
                    code: 'PGRST205',
                    message: 'Could not find the table in the schema cache',
                  },
                },
          product_certifications: () =>
            schemaDeployed
              ? { data: [], error: null }
              : {
                  data: null,
                  error: {
                    code: 'PGRST205',
                    message: 'Could not find the table in the schema cache',
                  },
                },
        },
        {
          onFrom: () => {
            queryCount += 1;
          },
        }
      );

      // 1st call hits PostgREST (4 parallel queries) and caches missing-schema state without error logs
      const { result: first, lines: firstLines } = await captureConsoleErrors(
        () =>
          getProductOriginProfile({
            masterProductId: '22222222-2222-4222-8222-222222222221',
            client: dynamicClient,
          })
      );
      assert.equal(first.schemaReady, false);
      assert.equal(queryCount, 4);
      assert.equal(firstLines.length, 0);

      // Even if migration deploys mid-TTL, repeated calls within TTL skip DB queries
      schemaDeployed = true;
      fakeNow += ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS - 1;
      const second = await getProductOriginProfile({
        masterProductId: '33333333-3333-4333-8333-333333333333',
        client: dynamicClient,
      });
      assert.equal(second.schemaReady, false);
      assert.equal(queryCount, 4);

      // Once TTL expires, querying resumes and picks up deployed schema
      fakeNow += 1;
      const third = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222221',
        client: dynamicClient,
      });
      assert.equal(third.schemaReady, true);
      assert.equal(third.identifiers.length, 1);
      assert.equal(queryCount, 8);

      // Verify resetOriginSchemaCacheForTests clears an active TTL immediately
      schemaDeployed = false;
      const fourth = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222221',
        client: dynamicClient,
      });
      assert.equal(fourth.schemaReady, false);
      assert.equal(queryCount, 12);

      schemaDeployed = true;
      resetOriginSchemaCacheForTests();
      const fifth = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222221',
        client: dynamicClient,
      });
      assert.equal(fifth.schemaReady, true);
      assert.equal(queryCount, 16);
    } finally {
      Date.now = origDateNow;
    }
  });

  it('supports default-client React.cache path and caches PGRST205 across default-client calls', async () => {
    const prevFetch = globalThis.fetch;
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'stub-anon-key';
    resetRateClientForTests();

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          code: 'PGRST205',
          message: 'Could not find the table in the schema cache',
        }),
        {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }) as typeof fetch;

    try {
      const first = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222221',
      });
      assert.equal(first.schemaReady, false);
      assert.equal(fetchCalls, 4);

      const second = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222221',
      });
      assert.equal(second.schemaReady, false);
      assert.equal(fetchCalls, 4);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevKey === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
      resetRateClientForTests();
    }
  });

  it('matches EAN-8 scans against 12-digit and 13-digit zero-padded catalog rows (DOS/Rate#4356)', async () => {
    for (const [identifierType, storedValue] of [
      ['upc_a', '000096385074'],
      ['ean13', '0000096385074'],
    ] as const) {
      let matchedCandidates: unknown[] = [];
      const client = createMockRateClient(
        {
          product_identifiers: {
            data: [
              {
                id: '10000000-0000-4000-8000-000000000188',
                master_product_id: '22222222-2222-4222-8222-222222222188',
                item_id: null,
                identifier_type: identifierType,
                identifier_value: storedValue,
                normalized_value: storedValue,
                market_code: null,
                gs1_prefix_country: null,
                country_of_origin: 'VN',
                authorized_distributor: null,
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
                id: '22222222-2222-4222-8222-222222222188',
                slug: `padded-${identifierType}-item`,
                name: `Padded ${identifierType} Item`,
                brand: 'RateBrand',
                model: null,
                category_id: null,
                status: 'published',
                rating_score: 4.6,
                user_rating_weighted: 4.6,
                average_rating: 4.6,
                expert_rating: null,
                total_reviews: 8,
                authentic_review_count: 8,
                min_price: 30000,
                metadata: { category_slug: 'supplements' },
                specifications: null,
              },
            ],
            error: null,
          },
          product_certifications: { data: [], error: null },
        },
        {
          onIn: (table, column, values) => {
            if (
              table === 'product_identifiers' &&
              column === 'normalized_value'
            ) {
              matchedCandidates = values;
            }
          },
        }
      );

      const res = await lookupMasterProductByGtin('96385074', { client });
      assert.ok(res && res.matched);
      assert.equal(res.gtin, '96385074');
      assert.equal(res.gtinKind, 'ean8');
      assert.equal(res.match.matchedIdentifier.normalizedValue, storedValue);
      assert.equal(
        matchedCandidates.includes(storedValue),
        true,
        `EAN-8 lookup must include ${storedValue}`
      );
    }
  });

  it('orders lookupMasterProductByGtin certification queries deterministically with MAX_CERTIFICATIONS_PER_PRODUCT limit (DOS/Rate#4356)', async () => {
    assert.equal(MAX_CERTIFICATIONS_PER_PRODUCT, 50);

    for (const itemId of [null, '33333333-3333-4333-8333-333333333333']) {
      const certOrders: string[] = [];
      const certLimits: number[] = [];

      const client = createMockRateClient(
        {
          product_identifiers: {
            data: [
              {
                id: '10000000-0000-4000-8000-000000000201',
                master_product_id: '22222222-2222-4222-8222-222222222201',
                item_id: itemId,
                identifier_type: 'ean13',
                identifier_value: '8934563138165',
                normalized_value: '8934563138165',
                market_code: null,
                gs1_prefix_country: 'VN',
                country_of_origin: 'VN',
                authorized_distributor: null,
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
                id: '22222222-2222-4222-8222-222222222201',
                slug: 'certified-product',
                name: 'Certified Product',
                brand: 'RateBrand',
                model: null,
                category_id: null,
                status: 'published',
                rating_score: 4.5,
                user_rating_weighted: 4.5,
                average_rating: 4.5,
                expert_rating: null,
                total_reviews: 5,
                authentic_review_count: 5,
                min_price: 100000,
                metadata: { category_slug: 'smartphones' },
                specifications: null,
              },
            ],
            error: null,
          },
          product_certifications: { data: [], error: null },
        },
        {
          onOrder: (table, column) => {
            if (table === 'product_certifications') {
              certOrders.push(column);
            }
          },
          onLimit: (table, count) => {
            if (table === 'product_certifications') {
              certLimits.push(count);
            }
          },
        }
      );

      const res = await lookupMasterProductByGtin('8934563138165', { client });
      assert.ok(res && res.matched);
      assert.deepEqual(certOrders, ['verification_status', 'id']);
      assert.deepEqual(certLimits, [MAX_CERTIFICATIONS_PER_PRODUCT]);
    }
  });

  it('shares the 60s missing-table TTL short-circuit between lookupMasterProductByGtin and getProductOriginProfile (DOS/Rate#4356)', async () => {
    let fakeNow = 1_700_000_000_000;
    const origDateNow = Date.now;
    Date.now = () => fakeNow;

    try {
      let queryCount = 0;
      let schemaDeployed = false;

      const dynamicClient = createMockRateClient(
        {
          product_identifiers: () =>
            schemaDeployed
              ? {
                  data: [
                    {
                      id: '10000000-0000-4000-8000-000000000301',
                      master_product_id: '22222222-2222-4222-8222-222222222301',
                      item_id: null,
                      identifier_type: 'ean13',
                      identifier_value: '8934563138165',
                      normalized_value: '8934563138165',
                      market_code: null,
                      gs1_prefix_country: 'VN',
                      country_of_origin: 'VN',
                      authorized_distributor: null,
                      provenance: 'brand_official',
                      source_url: null,
                      verified_at: null,
                    },
                  ],
                  error: null,
                }
              : {
                  data: null,
                  error: {
                    code: 'PGRST205',
                    message: 'Could not find the table in the schema cache',
                  },
                },
          master_products: {
            data: [
              {
                id: '22222222-2222-4222-8222-222222222301',
                slug: 'ttl-recovered-product',
                name: 'TTL Recovered Product',
                brand: 'RateBrand',
                model: null,
                category_id: null,
                status: 'published',
                rating_score: 4.6,
                user_rating_weighted: 4.6,
                average_rating: 4.6,
                expert_rating: null,
                total_reviews: 4,
                authentic_review_count: 4,
                min_price: 200000,
                metadata: { category_slug: 'smartphones' },
                specifications: null,
              },
            ],
            error: null,
          },
          product_certifications: () =>
            schemaDeployed
              ? { data: [], error: null }
              : {
                  data: null,
                  error: {
                    code: 'PGRST205',
                    message: 'Could not find the table in the schema cache',
                  },
                },
        },
        {
          onFrom: () => {
            queryCount += 1;
          },
        }
      );

      // 1. Cold lookupMasterProductByGtin hits PostgREST, logs warn, and arms 60s TTL
      const { result: firstLookup, lines: firstWarnLines } =
        await captureConsoleErrors(() =>
          lookupMasterProductByGtin('8934563138165', { client: dynamicClient })
        );
      assert.deepEqual(firstLookup, {
        matched: false,
        schemaReady: false,
        gtin: '8934563138165',
        gtinKind: 'ean13',
        match: null,
      });
      assert.equal(queryCount, 1);
      assert.equal(firstWarnLines.length, 1);

      // 2. Within TTL, both lookupMasterProductByGtin and getProductOriginProfile skip DB
      schemaDeployed = true;
      fakeNow += ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS - 1;

      const { result: cachedLookup, lines: cachedWarnLines } =
        await captureConsoleErrors(() =>
          lookupMasterProductByGtin('8934563138165', { client: dynamicClient })
        );
      assert.deepEqual(cachedLookup, {
        matched: false,
        schemaReady: false,
        gtin: '8934563138165',
        gtinKind: 'ean13',
        match: null,
      });
      assert.equal(queryCount, 1);
      assert.equal(cachedWarnLines.length, 0);

      const cachedProfile = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222301',
        client: dynamicClient,
      });
      assert.equal(cachedProfile.schemaReady, false);
      assert.equal(queryCount, 1);

      // Invalid GTIN / IMEI still returns null even while TTL is active
      assert.equal(
        await lookupMasterProductByGtin('356938035643809', {
          client: dynamicClient,
        }),
        null
      );

      // 3. After TTL expires, lookupMasterProductByGtin resumes and matches deployed schema
      fakeNow += 1;
      const recovered = await lookupMasterProductByGtin('8934563138165', {
        client: dynamicClient,
      });
      assert.ok(recovered && recovered.matched);
      assert.equal(recovered.match.slug, 'ttl-recovered-product');
      assert.equal(queryCount, 7); // 1 initial PGRST205 + product_identifiers (GTIN) + master_products + product_certifications + product_identifiers (siblings) + product_attestations + product_origin_profiles

      // 4. Thrown missing-relation error in lookupMasterProductByGtin also arms shared TTL
      let thrownCalls = 0;
      const throwingClient = createMockRateClient(
        {
          product_identifiers: () => {
            throw {
              code: '42P01',
              message: 'relation "rate.product_identifiers" does not exist',
            };
          },
        },
        {
          onFrom: () => {
            thrownCalls += 1;
          },
        }
      );

      const { result: thrownFirst } = await captureConsoleErrors(() =>
        lookupMasterProductByGtin('8934563138165', { client: throwingClient })
      );
      assert.equal(thrownFirst?.schemaReady, false);
      assert.equal(thrownCalls, 1);

      const thrownSecond = await lookupMasterProductByGtin('8934563138165', {
        client: throwingClient,
      });
      assert.equal(thrownSecond?.schemaReady, false);
      assert.equal(thrownCalls, 1);

      // 5. Missing-schema TTL armed by getProductOriginProfile also short-circuits lookupMasterProductByGtin
      resetOriginSchemaCacheForTests();
      schemaDeployed = false;
      const beforeProfileCount = queryCount;
      const missingProfile = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222301',
        client: dynamicClient,
      });
      assert.equal(missingProfile.schemaReady, false);
      assert.equal(queryCount, beforeProfileCount + 4);

      const skippedLookup = await lookupMasterProductByGtin('8934563138165', {
        client: dynamicClient,
      });
      assert.equal(skippedLookup?.schemaReady, false);
      assert.equal(queryCount, beforeProfileCount + 4);
    } finally {
      Date.now = origDateNow;
    }
  });

  it('isolates missing product_certifications TTL from GTIN identifier lookups on partial rollout (DOS/Rate#4356)', async () => {
    let certQueries = 0;
    const partialRolloutClient = createMockRateClient(
      {
        product_identifiers: {
          data: [
            {
              id: '10000000-0000-4000-8000-000000000401',
              master_product_id: '22222222-2222-4222-8222-222222222401',
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: null,
              gs1_prefix_country: 'VN',
              country_of_origin: 'VN',
              authorized_distributor: null,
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
              id: '22222222-2222-4222-8222-222222222401',
              slug: 'partial-rollout-product',
              name: 'Partial Rollout Product',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.5,
              user_rating_weighted: 4.5,
              average_rating: 4.5,
              expert_rating: null,
              total_reviews: 3,
              authentic_review_count: 3,
              min_price: 150000,
              metadata: { category_slug: 'smartphones' },
              specifications: null,
            },
          ],
          error: null,
        },
        product_certifications: () => {
          throw {
            code: 'PGRST205',
            message:
              'Could not find the table rate.product_certifications in the schema cache',
          };
        },
      },
      {
        onFrom: (table) => {
          if (table === 'product_certifications') {
            certQueries += 1;
          }
        },
      }
    );

    // First lookup tolerates thrown missing-cert-table error, matches product, and caches cert-only TTL
    const { result: first, lines: warnLines } = await captureConsoleErrors(() =>
      lookupMasterProductByGtin('8934563138165', {
        client: partialRolloutClient,
      })
    );
    assert.ok(first && first.matched);
    assert.equal(first.match.slug, 'partial-rollout-product');
    assert.deepEqual(first.match.certifications, []);
    assert.equal(certQueries, 1);
    assert.equal(warnLines.length, 1);

    // Second lookup STILL matches from product_identifiers and skips product_certifications query
    const second = await lookupMasterProductByGtin('8934563138165', {
      client: partialRolloutClient,
    });
    assert.ok(second && second.matched);
    assert.equal(second.match.slug, 'partial-rollout-product');
    assert.deepEqual(second.match.certifications, []);
    assert.equal(certQueries, 1);
  });

  it('isolates missing product_attestations TTL from identifiers & certifications and surfaces latest attestation summary (DOS/Rate#4365)', async () => {
    const origDateNow = Date.now;
    let fakeNow = Date.parse('2026-12-19T12:00:00Z');
    Date.now = () => fakeNow;

    let attTableDeployed = false;
    let attQueries = 0;
    const sampleUid =
      '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c';
    const sampleSchemaUid =
      '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001';
    const sampleBundleHash =
      '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8';
    const sampleTxHash =
      '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f';

    const dynamicClient = createMockRateClient(
      {
        product_identifiers: {
          data: [
            {
              id: '10000000-0000-4000-8000-000000000501',
              master_product_id: '22222222-2222-4222-8222-222222222501',
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: 'VN/A',
              gs1_prefix_country: 'VN',
              country_of_origin: 'CN',
              authorized_distributor: 'Apple Vietnam LLC',
              provenance: 'brand_official',
              source_url: 'https://www.apple.com/vn/',
              verified_at: '2026-12-18T00:00:00Z',
            },
          ],
          error: null,
        },
        product_certifications: { data: [], error: null },
        master_products: {
          data: [
            {
              id: '22222222-2222-4222-8222-222222222501',
              slug: 'attested-phone',
              name: 'Attested Phone',
              brand: 'RateBrand',
              model: null,
              category_id: null,
              status: 'published',
              rating_score: 4.8,
              user_rating_weighted: 4.8,
              average_rating: 4.8,
              expert_rating: 8.8,
              total_reviews: 10,
              authentic_review_count: 10,
              min_price: 15000000,
              merchant_count: 2,
              thumbnail: null,
              images: null,
              metadata: { category_slug: 'smartphones' },
              specifications: null,
            },
          ],
          error: null,
        },
        product_attestations: () =>
          attTableDeployed
            ? {
                data: [
                  {
                    attestation_uid:
                      '0x0000000000000000000000000000000000000000000000000000000000000001',
                    chain_id: 7979,
                    schema_uid: sampleSchemaUid,
                    evidence_bundle_hash: sampleBundleHash,
                    tx_hash: sampleTxHash,
                    verifier_tier: 2,
                    active_cert_count: 1,
                    status: 'superseded',
                    revoked_at: null,
                    revocation_reason: 'superseded',
                    superseded_by_uid: sampleUid,
                    expires_at: '2027-12-18T00:00:00Z',
                    created_at: '2026-12-18T00:00:00Z',
                  },
                  {
                    attestation_uid: sampleUid,
                    chain_id: 7979,
                    schema_uid: sampleSchemaUid,
                    evidence_bundle_hash: sampleBundleHash,
                    tx_hash: sampleTxHash,
                    verifier_tier: 1,
                    active_cert_count: 2,
                    status: 'active',
                    revoked_at: null,
                    revocation_reason: null,
                    superseded_by_uid: null,
                    expires_at: '2027-12-19T00:00:00Z',
                    created_at: '2026-12-19T00:00:00Z',
                  },
                ],
                error: null,
              }
            : {
                data: null,
                error: {
                  code: 'PGRST205',
                  message:
                    'Could not find the table rate.product_attestations in the schema cache',
                },
              },
      },
      {
        onFrom: (table) => {
          if (table === 'product_attestations') {
            attQueries += 1;
          }
        },
      }
    );

    try {
      // 1. Missing product_attestations MUST NOT degrade schemaReady or drop identifiers
      const profile1 = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222501',
        client: dynamicClient,
      });
      assert.equal(profile1.schemaReady, true);
      assert.equal(profile1.identifiers.length, 1);
      assert.equal(profile1.attestation, null);
      assert.equal(attQueries, 1);

      // 2. Within isolated 60s TTL, both getProductOriginProfile and lookupMasterProductByGtin skip product_attestations
      attTableDeployed = true;
      fakeNow += ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS - 1;

      const lookupWithinTtl = await lookupMasterProductByGtin('8934563138165', {
        client: dynamicClient,
      });
      assert.ok(lookupWithinTtl && lookupWithinTtl.matched);
      assert.equal(lookupWithinTtl.match.attestation, null);
      assert.equal(attQueries, 1);

      // 3. Once TTL expires, querying resumes and selects newest active attestation
      fakeNow += 1;
      const profileAfterTtl = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222501',
        client: dynamicClient,
      });
      assert.equal(profileAfterTtl.schemaReady, true);
      assert.ok(profileAfterTtl.attestation);
      assert.equal(profileAfterTtl.attestation.attestationUid, sampleUid);
      assert.equal(profileAfterTtl.attestation.status, 'active');
      assert.equal(profileAfterTtl.attestation.verifierTier, 1);
      assert.equal(profileAfterTtl.attestation.activeCertCount, 2);
      assert.equal(attQueries, 2);

      // 4. lookupMasterProductByGtin also surfaces the attestation summary
      const lookupAfterTtl = await lookupMasterProductByGtin('8934563138165', {
        client: dynamicClient,
      });
      assert.ok(lookupAfterTtl && lookupAfterTtl.matched);
      assert.equal(lookupAfterTtl.match.attestation?.attestationUid, sampleUid);
      assert.equal(attQueries, 3);
    } finally {
      Date.now = origDateNow;
    }
  });

  it('resolves environment-aware target DOS Chain ID and prefers Mainnet 7979 over Testnet 3939 (DOS/Rate#4374)', async () => {
    assert.equal(DEFAULT_DOS_CHAIN_ID, 7979);
    assert.equal(resolveTargetDosChainId({}), 7979);
    assert.equal(resolveTargetDosChainId({ DOS_CHAIN_ID: '7979' }), 7979);
    assert.equal(resolveTargetDosChainId({ DOS_CHAIN_ID: '3939' }), 3939);
    assert.equal(resolveTargetDosChainId({ DOS_CHAIN_ID: 'testnet' }), 3939);
    assert.equal(
      resolveTargetDosChainId({ NEXT_PUBLIC_DOS_CHAIN_ID: '3939' }),
      3939
    );
    assert.equal(
      resolveTargetDosChainId({
        DOS_CHAIN_ID: '7979',
        NEXT_PUBLIC_DOS_CHAIN_ID: '3939',
      }),
      7979
    );
    assert.equal(
      resolveTargetDosChainId({
        DOS_CHAIN_ID: '   ',
        NEXT_PUBLIC_DOS_CHAIN_ID: '3939',
      }),
      3939
    );
    assert.equal(resolveTargetDosChainId({ DOS_CHAIN_ID: 'invalid' }), 7979);
    assert.equal(resolveTargetDosChainId({ DOS_CHAIN_ID: '1' }), 7979);

    const mainnetUid =
      '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const testnetUid =
      '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const schemaUid =
      '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001';
    const bundleHash =
      '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8';
    const txHash =
      '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f';

    const mixedRows = [
      {
        attestation_uid: testnetUid,
        chain_id: 3939,
        schema_uid: schemaUid,
        evidence_bundle_hash: bundleHash,
        tx_hash: txHash,
        verifier_tier: 1,
        active_cert_count: 1,
        status: 'active',
        revoked_at: null,
        revocation_reason: null,
        superseded_by_uid: null,
        expires_at: '2029-12-19T00:00:00Z',
        created_at: '2026-12-20T00:00:00Z',
      },
      {
        attestation_uid: mainnetUid,
        chain_id: 7979,
        schema_uid: schemaUid,
        evidence_bundle_hash: bundleHash,
        tx_hash: txHash,
        verifier_tier: 1,
        active_cert_count: 1,
        status: 'active',
        revoked_at: null,
        revocation_reason: null,
        superseded_by_uid: null,
        expires_at: '2029-12-19T00:00:00Z',
        created_at: '2026-12-18T00:00:00Z',
      },
    ];

    // Even when Testnet 3939 row is newer, default selector prefers Mainnet 7979.
    const defaultPick = selectLatestAttestationSummary(mixedRows);
    assert.equal(defaultPick?.chainId, 7979);
    assert.equal(defaultPick?.attestationUid, mainnetUid);

    // Explicit Testnet preference selects 3939.
    const testnetPick = selectLatestAttestationSummary(mixedRows, {
      preferredChainId: 3939,
    });
    assert.equal(testnetPick?.chainId, 3939);
    assert.equal(testnetPick?.attestationUid, testnetUid);

    // Strict chain filter never leaks Testnet-only rows onto Mainnet.
    const strictMainnet = selectLatestAttestationSummary([mixedRows[0]!], {
      preferredChainId: 7979,
      strictChainFilter: true,
    });
    assert.equal(strictMainnet, null);

    // DB query layer passes `.eq('chain_id', targetChainId)` and strips wrong-chain rows.
    const origDosChainId = process.env.DOS_CHAIN_ID;
    const origNextPublicDosChainId = process.env.NEXT_PUBLIC_DOS_CHAIN_ID;
    const origVercelEnv = process.env.VERCEL_ENV;
    const origAppEnv = process.env.APP_ENV;
    try {
      delete process.env.DOS_CHAIN_ID;
      delete process.env.NEXT_PUBLIC_DOS_CHAIN_ID;
      delete process.env.VERCEL_ENV;
      delete process.env.APP_ENV;

      const eqCalls: Array<{ table: string; column: string; value: unknown }> =
        [];
      const testnetOnlyClient = createMockRateClient(
        {
          product_identifiers: { data: [], error: null },
          product_certifications: { data: [], error: null },
          product_attestations: { data: [mixedRows[0]!], error: null },
        },
        {
          onEq: (table, column, value) => {
            eqCalls.push({ table, column, value });
          },
        }
      );

      const prodProfile = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222502',
        client: testnetOnlyClient,
      });
      assert.equal(prodProfile.attestation, null);
      assert.ok(
        eqCalls.some(
          (call) =>
            call.table === 'product_attestations' &&
            call.column === 'chain_id' &&
            call.value === 7979
        )
      );

      // Switching DOS_CHAIN_ID=3939 queries Testnet 3939 and accepts the Testnet row.
      process.env.DOS_CHAIN_ID = '3939';
      eqCalls.length = 0;
      const testnetProfile = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222502',
        client: testnetOnlyClient,
      });
      assert.equal(testnetProfile.attestation?.chainId, 3939);
      assert.equal(testnetProfile.attestation?.attestationUid, testnetUid);
      assert.ok(
        eqCalls.some(
          (call) =>
            call.table === 'product_attestations' &&
            call.column === 'chain_id' &&
            call.value === 3939
        )
      );
    } finally {
      if (origDosChainId === undefined) {
        delete process.env.DOS_CHAIN_ID;
      } else {
        process.env.DOS_CHAIN_ID = origDosChainId;
      }
      if (origNextPublicDosChainId === undefined) {
        delete process.env.NEXT_PUBLIC_DOS_CHAIN_ID;
      } else {
        process.env.NEXT_PUBLIC_DOS_CHAIN_ID = origNextPublicDosChainId;
      }
      if (origVercelEnv === undefined) {
        delete process.env.VERCEL_ENV;
      } else {
        process.env.VERCEL_ENV = origVercelEnv;
      }
      if (origAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = origAppEnv;
      }
    }
  });

  it('orders product_identifiers lookup deterministically and tie-breaks candidates by provenance, verified_at, created_at, and id (DOS/Rate#4380)', async () => {
    const idOrders: Array<{ column: string; options?: unknown }> = [];
    const masterA = '22222222-2222-4222-8222-222222222901';
    const masterB = '22222222-2222-4222-8222-222222222902';
    const masterC = '22222222-2222-4222-8222-222222222903';

    const makeMaster = (id: string, slug: string) => ({
      id,
      slug,
      name: `Product ${slug}`,
      brand: 'RateBrand',
      model: null,
      category_id: null,
      status: 'published',
      rating_score: 4.5,
      user_rating_weighted: 4.5,
      average_rating: 4.5,
      expert_rating: null,
      total_reviews: 5,
      authentic_review_count: 5,
      min_price: 100000,
      merchant_count: 2,
      thumbnail: null,
      images: null,
      metadata: { category_slug: 'smartphones' },
      specifications: null,
    });

    const makeIdentifier = (overrides: Record<string, unknown>) => ({
      id: '10000000-0000-4000-8000-000000000901',
      master_product_id: masterA,
      item_id: null,
      identifier_type: 'ean13',
      identifier_value: '8934563138165',
      normalized_value: '8934563138165',
      market_code: null,
      gs1_prefix_country: 'VN',
      country_of_origin: 'VN',
      authorized_distributor: null,
      provenance: 'open_catalog',
      source_url: null,
      verified_at: null,
      created_at: '2026-12-10T00:00:00Z',
      ...overrides,
    });

    // 1. Query sends deterministic .order() chain before .limit(10) and verified_at desc wins within same provenance.
    const verifiedCandidate = makeIdentifier({
      id: '10000000-0000-4000-8000-000000000999',
      master_product_id: masterB,
      verified_at: '2026-12-18T12:00:00Z',
      created_at: '2026-12-15T00:00:00Z',
    });
    const unverifiedCandidate = makeIdentifier({
      id: '10000000-0000-4000-8000-000000000001',
      master_product_id: masterA,
      verified_at: null,
      created_at: '2026-12-01T00:00:00Z',
    });

    for (const orderedRows of [
      [unverifiedCandidate, verifiedCandidate],
      [verifiedCandidate, unverifiedCandidate],
    ]) {
      idOrders.length = 0;
      const client = createMockRateClient(
        {
          product_identifiers: { data: orderedRows, error: null },
          master_products: {
            data: [
              makeMaster(masterA, 'master-a'),
              makeMaster(masterB, 'master-b'),
            ],
            error: null,
          },
          product_certifications: { data: [], error: null },
        },
        {
          onOrder: (table, column, options) => {
            if (table === 'product_identifiers') {
              idOrders.push({ column, options });
            }
          },
        }
      );

      const res = await lookupMasterProductByGtin('8934563138165', { client });
      assert.ok(res && res.matched);
      assert.equal(res.match.masterProductId, masterB);
      const expectedIdentifierOrders = [
        {
          column: 'verified_at',
          options: { ascending: false, nullsFirst: false },
        },
        { column: 'created_at', options: { ascending: true } },
        { column: 'id', options: { ascending: true } },
      ];
      assert.deepEqual(idOrders, [
        ...expectedIdentifierOrders,
        ...expectedIdentifierOrders,
      ]);
    }

    // 2. When provenance and verified_at tie, earlier created_at wins regardless of input order.
    const olderCreated = makeIdentifier({
      id: '10000000-0000-4000-8000-000000000950',
      master_product_id: masterC,
      verified_at: null,
      created_at: '2026-12-01T00:00:00Z',
    });
    const newerCreated = makeIdentifier({
      id: '10000000-0000-4000-8000-000000000100',
      master_product_id: masterA,
      verified_at: null,
      created_at: '2026-12-12T00:00:00Z',
    });
    for (const orderedRows of [
      [newerCreated, olderCreated],
      [olderCreated, newerCreated],
    ]) {
      const client = createMockRateClient({
        product_identifiers: { data: orderedRows, error: null },
        master_products: {
          data: [
            makeMaster(masterA, 'master-a'),
            makeMaster(masterC, 'master-c'),
          ],
          error: null,
        },
        product_certifications: { data: [], error: null },
      });
      const res = await lookupMasterProductByGtin('8934563138165', { client });
      assert.ok(res && res.matched);
      assert.equal(res.match.masterProductId, masterC);
    }

    // 3. When provenance, verified_at, and created_at all tie, smaller id ascending wins.
    const smallerId = makeIdentifier({
      id: '10000000-0000-4000-8000-000000000111',
      master_product_id: masterA,
      verified_at: null,
      created_at: '2026-12-10T00:00:00Z',
    });
    const largerId = makeIdentifier({
      id: '10000000-0000-4000-8000-000000000222',
      master_product_id: masterB,
      verified_at: null,
      created_at: '2026-12-10T00:00:00Z',
    });
    for (const orderedRows of [
      [largerId, smallerId],
      [smallerId, largerId],
    ]) {
      const client = createMockRateClient({
        product_identifiers: { data: orderedRows, error: null },
        master_products: {
          data: [
            makeMaster(masterA, 'master-a'),
            makeMaster(masterB, 'master-b'),
          ],
          error: null,
        },
        product_certifications: { data: [], error: null },
      });
      const res = await lookupMasterProductByGtin('8934563138165', { client });
      assert.ok(res && res.matched);
      assert.equal(res.match.masterProductId, masterA);
    }
  });

  it('forces Mainnet 7979 in Production regardless of NEXT_PUBLIC_DOS_CHAIN_ID or DOS_CHAIN_ID (DOS/Rate#4380)', async () => {
    assert.equal(
      resolveTargetDosChainId({
        VERCEL_ENV: 'production',
        NEXT_PUBLIC_DOS_CHAIN_ID: '3939',
      }),
      7979
    );
    assert.equal(
      resolveTargetDosChainId({
        VERCEL_ENV: 'production',
        DOS_CHAIN_ID: '3939',
      }),
      7979
    );
    assert.equal(
      resolveTargetDosChainId({
        VERCEL_ENV: 'PRODUCTION',
        DOS_CHAIN_ID: 'testnet',
        NEXT_PUBLIC_DOS_CHAIN_ID: '3939',
      }),
      7979
    );
    assert.equal(
      resolveTargetDosChainId({
        APP_ENV: 'production',
        NEXT_PUBLIC_DOS_CHAIN_ID: '3939',
      }),
      7979
    );
    // Non-production Preview / Development environments still allow Testnet opt-in.
    assert.equal(
      resolveTargetDosChainId({
        VERCEL_ENV: 'preview',
        NEXT_PUBLIC_DOS_CHAIN_ID: '3939',
      }),
      3939
    );
    assert.equal(
      resolveTargetDosChainId({
        VERCEL_ENV: 'development',
        DOS_CHAIN_ID: '3939',
      }),
      3939
    );

    // End-to-end DB guard: VERCEL_ENV=production queries chain_id=7979 and blocks Testnet rows
    // even if NEXT_PUBLIC_DOS_CHAIN_ID=3939 and DOS_CHAIN_ID=3939 are set.
    const origVercelEnv = process.env.VERCEL_ENV;
    const origDosChainId = process.env.DOS_CHAIN_ID;
    const origNextPublicDosChainId = process.env.NEXT_PUBLIC_DOS_CHAIN_ID;
    try {
      process.env.VERCEL_ENV = 'production';
      process.env.DOS_CHAIN_ID = '3939';
      process.env.NEXT_PUBLIC_DOS_CHAIN_ID = '3939';

      const eqCalls: Array<{ table: string; column: string; value: unknown }> =
        [];
      const client = createMockRateClient(
        {
          product_identifiers: { data: [], error: null },
          product_certifications: { data: [], error: null },
          product_attestations: {
            data: [
              {
                attestation_uid:
                  '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                chain_id: 3939,
                schema_uid:
                  '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001',
                evidence_bundle_hash:
                  '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8',
                tx_hash:
                  '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f',
                verifier_tier: 1,
                active_cert_count: 1,
                status: 'active',
                revoked_at: null,
                revocation_reason: null,
                superseded_by_uid: null,
                expires_at: '2029-12-19T00:00:00Z',
                created_at: '2026-12-20T00:00:00Z',
              },
            ],
            error: null,
          },
        },
        {
          onEq: (table, column, value) => {
            eqCalls.push({ table, column, value });
          },
        }
      );

      const profile = await getProductOriginProfile({
        masterProductId: '22222222-2222-4222-8222-222222222599',
        client,
      });
      assert.equal(profile.attestation, null);
      assert.ok(
        eqCalls.some(
          (call) =>
            call.table === 'product_attestations' &&
            call.column === 'chain_id' &&
            call.value === 7979
        )
      );
    } finally {
      if (origVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = origVercelEnv;
      if (origDosChainId === undefined) delete process.env.DOS_CHAIN_ID;
      else process.env.DOS_CHAIN_ID = origDosChainId;
      if (origNextPublicDosChainId === undefined) {
        delete process.env.NEXT_PUBLIC_DOS_CHAIN_ID;
      } else {
        process.env.NEXT_PUBLIC_DOS_CHAIN_ID = origNextPublicDosChainId;
      }
    }
  });

  it('degrades product_origin_profiles PGRST205/42P01 cleanly with isolated 60s TTL and logs 42703 column drift (DOS/Rate#4419)', async () => {
    const masterId = '22222222-2222-4222-8222-222222224419';
    const origDateNow = Date.now;
    let fakeNow = 1_800_000_000_000;
    Date.now = () => fakeNow;

    let originProfileQueries = 0;
    let tableDeployed = false;

    const client = createMockRateClient(
      {
        product_identifiers: { data: [], error: null },
        product_certifications: {
          data: [
            {
              id: '20000000-0000-4000-8000-000000004419',
              master_product_id: masterId,
              item_id: null,
              cert_type: 'vn_attp_dksp',
              cert_number: '7221/2019/DKSP',
              issuing_authority: 'VFA (MOH Vietnam)',
              holder_name: 'Importer Co',
              holder_business_id: null,
              issued_at: '2019-06-01',
              expires_at: null,
              vietnamese_sub_label_required: true,
              official_lookup_url: 'https://nghidinh15.vfa.gov.vn',
              verification_status: 'authority_matched',
              provenance: 'regulatory_registry',
              notes: null,
            },
          ],
          error: null,
        },
        product_attestations: { data: [], error: null },
        product_origin_profiles: () =>
          tableDeployed
            ? {
                data: [
                  {
                    master_product_id: masterId,
                    country_of_origin: 'JP',
                    origin_status: 'resolved',
                    conflicting_countries: null,
                    provenance: 'open_catalog',
                    source_url: 'https://example.com/product',
                    source_listing_count: 3,
                    verified_at: '2026-12-19T10:00:00Z',
                  },
                ],
                error: null,
              }
            : {
                data: null,
                error: {
                  code: 'PGRST205',
                  message:
                    'Could not find the table rate.product_origin_profiles in the schema cache',
                },
              },
      },
      {
        onFrom: (table) => {
          if (table === 'product_origin_profiles') {
            originProfileQueries += 1;
          }
        },
      }
    );

    try {
      // 1. Missing product_origin_profiles degrades ONLY originProfile -> null;
      //    schemaReady stays true and certifications stay intact.
      const { result: preRollout, lines: warnLines } =
        await captureConsoleErrors(() =>
          getProductOriginProfile({ masterProductId: masterId, client })
        );
      assert.equal(preRollout.schemaReady, true);
      assert.equal(preRollout.identifiers.length, 0);
      assert.equal(preRollout.certifications.length, 1);
      assert.equal(preRollout.originProfile, null);
      assert.equal(originProfileQueries, 1);
      assert.equal(warnLines.length, 1);
      const parsedWarn = JSON.parse(warnLines[0]!) as {
        level: string;
        msg: string;
      };
      assert.equal(parsedWarn.level, 'warn');
      assert.equal(
        parsedWarn.msg,
        'product_origin_profiles schema unavailable'
      );

      // 2. Within 60s isolated TTL, product_origin_profiles is skipped without affecting other tables.
      tableDeployed = true;
      fakeNow += ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS - 1;
      const withinTtl = await getProductOriginProfile({
        masterProductId: masterId,
        client,
      });
      assert.equal(withinTtl.schemaReady, true);
      assert.equal(withinTtl.originProfile, null);
      assert.equal(originProfileQueries, 1);

      // 3. After TTL expires, product_origin_profiles recovers and returns resolved JP row.
      fakeNow += 1;
      const postRollout = await getProductOriginProfile({
        masterProductId: masterId,
        client,
      });
      assert.equal(postRollout.schemaReady, true);
      assert.equal(originProfileQueries, 2);
      assert.deepEqual(postRollout.originProfile, {
        masterProductId: masterId,
        countryOfOrigin: 'JP',
        originStatus: 'resolved',
        conflictingCountries: [],
        provenance: 'open_catalog',
        sourceUrl: 'https://example.com/product',
        sourceListingCount: 3,
        verifiedAt: '2026-12-19T10:00:00Z',
      });

      // 4. Column-drift error (42703) MUST log at error level and NOT arm missing-table TTL.
      let driftQueries = 0;
      const driftClient = createMockRateClient(
        {
          product_identifiers: { data: [], error: null },
          product_certifications: { data: [], error: null },
          product_attestations: { data: [], error: null },
          product_origin_profiles: {
            data: null,
            error: {
              code: '42703',
              message:
                'column product_origin_profiles.source_listing_count does not exist',
            },
          },
        },
        {
          onFrom: (table) => {
            if (table === 'product_origin_profiles') {
              driftQueries += 1;
            }
          },
        }
      );

      const { result: driftRes, lines: driftLines } =
        await captureConsoleErrors(() =>
          getProductOriginProfile({
            masterProductId: masterId,
            client: driftClient,
          })
        );
      assert.equal(driftRes.schemaReady, true);
      assert.equal(driftRes.originProfile, null);
      assert.equal(driftQueries, 1);
      assert.equal(driftLines.length, 1);
      const parsedDrift = JSON.parse(driftLines[0]!) as {
        level: string;
        msg: string;
        error?: { code?: string };
      };
      assert.equal(parsedDrift.level, 'error');
      assert.equal(parsedDrift.msg, 'product_origin_profiles query failed');
      assert.equal(parsedDrift.error?.code, '42703');

      // Immediate next request still hits DB because 42703 did NOT trip missing-schema TTL.
      const afterDrift = await getProductOriginProfile({
        masterProductId: masterId,
        client,
      });
      assert.equal(afterDrift.originProfile?.countryOfOrigin, 'JP');
      assert.equal(originProfileQueries, 3);
    } finally {
      Date.now = origDateNow;
    }
  });

  it('validates strict uppercase ISO-2 codes and fails closed on non-resolved origin profiles (DOS/Rate#4419)', () => {
    const masterId = '22222222-2222-4222-8222-222222224420';

    // Valid resolved row
    const resolved = normalizeOriginProfileRow({
      master_product_id: masterId.toUpperCase(),
      country_of_origin: 'NZ',
      origin_status: 'resolved',
      conflicting_countries: ['CN', 'VN'], // ignored on resolved
      provenance: 'brand_official',
      source_url: 'https://brand.example/origin',
      source_listing_count: 4,
      verified_at: '2026-12-19T12:00:00Z',
    });
    assert.deepEqual(resolved, {
      masterProductId: masterId,
      countryOfOrigin: 'NZ',
      originStatus: 'resolved',
      conflictingCountries: [],
      provenance: 'brand_official',
      sourceUrl: 'https://brand.example/origin',
      sourceListingCount: 4,
      verifiedAt: '2026-12-19T12:00:00Z',
    });

    // Reject lowercase, full country names, 3-letter codes, whitespace, or null on resolved
    for (const badCountry of [
      'nz',
      'New Zealand',
      'NZL',
      ' NZ ',
      '',
      null,
      12,
    ]) {
      assert.equal(
        normalizeOriginProfileRow({
          master_product_id: masterId,
          country_of_origin: badCountry,
          origin_status: 'resolved',
          provenance: 'open_catalog',
          source_listing_count: 1,
        }),
        null,
        `must reject invalid resolved country_of_origin: ${String(badCountry)}`
      );
    }

    // Conflicted MUST fail closed: strip any leaked country_of_origin, sort/dedupe valid ISO-2 list
    const conflicted = normalizeOriginProfileRow({
      master_product_id: masterId,
      country_of_origin: 'CN', // corrupted/leaked country MUST be dropped
      origin_status: 'conflicted',
      conflicting_countries: ['VN', 'CN', 'vn', 'China', 'CN', 'TH'],
      provenance: 'open_catalog',
      source_url: 'javascript:alert(1)',
      source_listing_count: 2,
      verified_at: null,
    });
    assert.deepEqual(conflicted, {
      masterProductId: masterId,
      countryOfOrigin: null,
      originStatus: 'conflicted',
      conflictingCountries: ['CN', 'TH', 'VN'],
      provenance: 'open_catalog',
      sourceUrl: null,
      sourceListingCount: 2,
      verifiedAt: null,
    });

    // Unknown MUST fail closed: countryOfOrigin is always null and conflictingCountries empty
    const unknown = normalizeOriginProfileRow({
      master_product_id: masterId,
      country_of_origin: 'US',
      origin_status: 'unknown',
      conflicting_countries: ['US', 'CN'],
      provenance: 'open_catalog',
      source_listing_count: -5,
      verified_at: null,
    });
    assert.deepEqual(unknown, {
      masterProductId: masterId,
      countryOfOrigin: null,
      originStatus: 'unknown',
      conflictingCountries: [],
      provenance: 'open_catalog',
      sourceUrl: null,
      sourceListingCount: 0,
      verifiedAt: null,
    });

    // Reject invalid status or invalid master UUID
    assert.equal(
      normalizeOriginProfileRow({
        master_product_id: masterId,
        country_of_origin: 'VN',
        origin_status: 'guessed',
      }),
      null
    );
    assert.equal(
      normalizeOriginProfileRow({
        master_product_id: 'not-a-uuid',
        country_of_origin: 'VN',
        origin_status: 'resolved',
      }),
      null
    );
  });

  it('enforces canonical display origin precedence and fail-closed conflict blocking (DOS/Rate#4419)', () => {
    const masterId = '22222222-2222-4222-8222-222222224421';

    const makeId = (
      overrides: Partial<ProductIdentifierRecord>
    ): ProductIdentifierRecord => ({
      id: '10000000-0000-4000-8000-000000004421',
      masterProductId: masterId,
      itemId: null,
      identifierType: 'ean13',
      identifierValue: '8934563138165',
      normalizedValue: '8934563138165',
      marketCode: null,
      gs1PrefixCountry: 'VN',
      countryOfOrigin: 'CN',
      authorizedDistributor: null,
      provenance: 'open_catalog',
      sourceUrl: null,
      verifiedAt: null,
      ...overrides,
    });

    const resolvedStandalone: StandaloneOriginProfileRecord = {
      masterProductId: masterId,
      countryOfOrigin: 'JP',
      originStatus: 'resolved',
      conflictingCountries: [],
      provenance: 'open_catalog',
      sourceUrl: 'https://catalog.example/jp',
      sourceListingCount: 3,
      verifiedAt: null,
    };

    const conflictedStandalone: StandaloneOriginProfileRecord = {
      masterProductId: masterId,
      countryOfOrigin: null,
      originStatus: 'conflicted',
      conflictingCountries: ['CN', 'VN'],
      provenance: 'open_catalog',
      sourceUrl: null,
      sourceListingCount: 2,
      verifiedAt: null,
    };

    // 1. Authoritative identifier (brand_official / regulatory_registry) beats product_origin_profiles
    for (const authProv of ['brand_official', 'regulatory_registry'] as const) {
      const res = resolveCanonicalDisplayOrigin({
        schemaReady: true,
        identifiers: [
          makeId({
            countryOfOrigin: 'VN',
            provenance: authProv,
            sourceUrl: 'https://official.example',
          }),
        ],
        certifications: [],
        originProfile: resolvedStandalone,
      });
      assert.ok(res && res.status === 'resolved');
      assert.equal(res.countryOfOrigin, 'VN');
      assert.equal(res.provenance, authProv);
      assert.equal(res.source, 'identifier');
    }

    // 2. product_origin_profiles (resolved) beats open_catalog identifier
    const profileOverOpenCatalog = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [
        makeId({ countryOfOrigin: 'CN', provenance: 'open_catalog' }),
      ],
      certifications: [],
      originProfile: resolvedStandalone,
    });
    assert.ok(
      profileOverOpenCatalog && profileOverOpenCatalog.status === 'resolved'
    );
    assert.equal(profileOverOpenCatalog.countryOfOrigin, 'JP');
    assert.equal(profileOverOpenCatalog.provenance, 'open_catalog');
    assert.equal(profileOverOpenCatalog.source, 'origin_profile');
    assert.equal(profileOverOpenCatalog.sourceListingCount, 3);

    // 3. product_origin_profiles (resolved) works with 0 identifiers (FMCG + identifier-less)
    const standaloneOnly = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [],
      certifications: [],
      originProfile: resolvedStandalone,
    });
    assert.ok(standaloneOnly && standaloneOnly.status === 'resolved');
    assert.equal(standaloneOnly.countryOfOrigin, 'JP');
    assert.equal(standaloneOnly.source, 'origin_profile');
    assert.equal(
      hasStructuredDisplayOrigin({
        schemaReady: true,
        identifiers: [],
        certifications: [],
        originProfile: resolvedStandalone,
      }),
      true
    );

    // 4. product_origin_profiles (conflicted) fails closed and blocks open_catalog identifier fallback
    const conflictedBlocked = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [
        makeId({ countryOfOrigin: 'CN', provenance: 'open_catalog' }),
      ],
      certifications: [],
      originProfile: conflictedStandalone,
    });
    assert.ok(conflictedBlocked && conflictedBlocked.status === 'conflicted');
    assert.equal(conflictedBlocked.countryOfOrigin, null);
    assert.deepEqual(conflictedBlocked.conflictingCountries, ['CN', 'VN']);
    assert.equal(conflictedBlocked.source, 'origin_profile');

    // 5. Authoritative brand_official identifier still resolves even if open_catalog profile is conflicted
    const authOverridesConflict = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [
        makeId({ countryOfOrigin: 'VN', provenance: 'brand_official' }),
      ],
      certifications: [],
      originProfile: conflictedStandalone,
    });
    assert.ok(
      authOverridesConflict && authOverridesConflict.status === 'resolved'
    );
    assert.equal(authOverridesConflict.countryOfOrigin, 'VN');
    assert.equal(authOverridesConflict.provenance, 'brand_official');

    // 6. When originProfile is null (PGRST205 pre-rollout) or unknown, falls back to open_catalog identifier
    const fallbackOpenCatalog = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [
        makeId({ countryOfOrigin: 'TH', provenance: 'open_catalog' }),
      ],
      certifications: [],
      originProfile: null,
    });
    assert.ok(fallbackOpenCatalog && fallbackOpenCatalog.status === 'resolved');
    assert.equal(fallbackOpenCatalog.countryOfOrigin, 'TH');
    assert.equal(fallbackOpenCatalog.source, 'identifier');

    // 7. Empty or unknown with 0 identifiers -> null and hasStructuredDisplayOrigin === false
    assert.equal(
      resolveCanonicalDisplayOrigin(EMPTY_PRODUCT_ORIGIN_PROFILE),
      null
    );
    assert.equal(
      hasStructuredDisplayOrigin(EMPTY_PRODUCT_ORIGIN_PROFILE),
      false
    );
    assert.equal(
      hasStructuredDisplayOrigin({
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
      }),
      false
    );

    // 8. Defense-in-depth: malformed manually constructed originProfile fails closed
    assert.equal(
      resolveCanonicalDisplayOrigin({
        schemaReady: true,
        identifiers: [],
        certifications: [],
        originProfile: {
          masterProductId: masterId,
          countryOfOrigin: 'jp', // lowercase invalid
          originStatus: 'resolved',
          conflictingCountries: [],
          provenance: 'open_catalog',
          sourceUrl: null,
          sourceListingCount: 1,
          verifiedAt: null,
        },
      }),
      null
    );

    // 9. Country label formatting
    assert.equal(formatOriginCountryLabel('JP', 'vi'), 'Nhật Bản (JP)');
    assert.equal(formatOriginCountryLabel('JP', 'en'), 'Japan (JP)');
    assert.equal(formatOriginCountryLabel('JP'), 'JP');
    assert.equal(formatOriginCountryLabel('ZZ', 'en'), 'ZZ');
  });

  it('guards standalone origin_profiles overrides by provenance priority (DOS/Rate#4428)', () => {
    const masterId = '22222222-2222-4222-8222-222222224428';

    const makeId = (
      overrides: Partial<ProductIdentifierRecord>
    ): ProductIdentifierRecord => ({
      id: '10000000-0000-4000-8000-000000004428',
      masterProductId: masterId,
      itemId: null,
      identifierType: 'ean13',
      identifierValue: '8934563138165',
      normalizedValue: '8934563138165',
      marketCode: null,
      gs1PrefixCountry: 'VN',
      countryOfOrigin: 'VN',
      authorizedDistributor: null,
      provenance: 'authorized_distributor',
      sourceUrl: 'https://distributor.example/product',
      verifiedAt: '2026-12-19T00:00:00Z',
      ...overrides,
    });

    const makeStandalone = (
      overrides: Partial<StandaloneOriginProfileRecord>
    ): StandaloneOriginProfileRecord => ({
      masterProductId: masterId,
      countryOfOrigin: 'JP',
      originStatus: 'resolved',
      conflictingCountries: [],
      provenance: 'open_catalog',
      sourceUrl: 'https://catalog.example/jp',
      sourceListingCount: 3,
      verifiedAt: null,
      ...overrides,
    });

    // 1. Higher-trust identifier (authorized_distributor / community_verified) is retained
    //    when standalone origin_profiles is lower-trust open_catalog (both resolved and conflicted)
    for (const higherProv of [
      'authorized_distributor',
      'community_verified',
    ] as const) {
      for (const standaloneCase of [
        makeStandalone({ originStatus: 'resolved', countryOfOrigin: 'JP' }),
        makeStandalone({
          originStatus: 'conflicted',
          countryOfOrigin: null,
          conflictingCountries: ['CN', 'JP'],
        }),
      ]) {
        const retained = resolveCanonicalDisplayOrigin({
          schemaReady: true,
          identifiers: [
            makeId({ countryOfOrigin: 'VN', provenance: higherProv }),
          ],
          certifications: [],
          originProfile: standaloneCase,
        });
        assert.ok(retained && retained.status === 'resolved');
        assert.equal(retained.countryOfOrigin, 'VN');
        assert.equal(retained.provenance, higherProv);
        assert.equal(retained.source, 'identifier');
      }
    }

    // Also retains authorized_distributor over lower-trust community_verified standalone
    const retainedDistributorOverCommunity = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [
        makeId({ countryOfOrigin: 'DE', provenance: 'authorized_distributor' }),
      ],
      certifications: [],
      originProfile: makeStandalone({
        originStatus: 'conflicted',
        countryOfOrigin: null,
        conflictingCountries: ['CN', 'DE'],
        provenance: 'community_verified',
      }),
    });
    assert.ok(
      retainedDistributorOverCommunity &&
        retainedDistributorOverCommunity.status === 'resolved'
    );
    assert.equal(retainedDistributorOverCommunity.countryOfOrigin, 'DE');
    assert.equal(
      retainedDistributorOverCommunity.provenance,
      'authorized_distributor'
    );
    assert.equal(retainedDistributorOverCommunity.source, 'identifier');

    // 2. Equal-trust standalone overrides identifier (both resolved and conflicted)
    const equalResolved = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [
        makeId({ countryOfOrigin: 'VN', provenance: 'community_verified' }),
      ],
      certifications: [],
      originProfile: makeStandalone({
        originStatus: 'resolved',
        countryOfOrigin: 'JP',
        provenance: 'community_verified',
      }),
    });
    assert.ok(equalResolved && equalResolved.status === 'resolved');
    assert.equal(equalResolved.countryOfOrigin, 'JP');
    assert.equal(equalResolved.provenance, 'community_verified');
    assert.equal(equalResolved.source, 'origin_profile');

    const equalConflicted = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [
        makeId({ countryOfOrigin: 'VN', provenance: 'authorized_distributor' }),
      ],
      certifications: [],
      originProfile: makeStandalone({
        originStatus: 'conflicted',
        countryOfOrigin: null,
        conflictingCountries: ['JP', 'VN'],
        provenance: 'authorized_distributor',
      }),
    });
    assert.ok(equalConflicted && equalConflicted.status === 'conflicted');
    assert.equal(equalConflicted.countryOfOrigin, null);
    assert.deepEqual(equalConflicted.conflictingCountries, ['JP', 'VN']);
    assert.equal(equalConflicted.provenance, 'authorized_distributor');
    assert.equal(equalConflicted.source, 'origin_profile');

    // 3. Higher-trust standalone overrides lower-trust identifier (both resolved and conflicted)
    const higherStandaloneResolved = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [
        makeId({ countryOfOrigin: 'CN', provenance: 'community_verified' }),
      ],
      certifications: [],
      originProfile: makeStandalone({
        originStatus: 'resolved',
        countryOfOrigin: 'KR',
        provenance: 'authorized_distributor',
      }),
    });
    assert.ok(
      higherStandaloneResolved && higherStandaloneResolved.status === 'resolved'
    );
    assert.equal(higherStandaloneResolved.countryOfOrigin, 'KR');
    assert.equal(higherStandaloneResolved.provenance, 'authorized_distributor');
    assert.equal(higherStandaloneResolved.source, 'origin_profile');

    const higherStandaloneConflicted = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [
        makeId({ countryOfOrigin: 'CN', provenance: 'community_verified' }),
      ],
      certifications: [],
      originProfile: makeStandalone({
        originStatus: 'conflicted',
        countryOfOrigin: null,
        conflictingCountries: ['CN', 'KR'],
        provenance: 'regulatory_registry',
      }),
    });
    assert.ok(
      higherStandaloneConflicted &&
        higherStandaloneConflicted.status === 'conflicted'
    );
    assert.equal(higherStandaloneConflicted.countryOfOrigin, null);
    assert.deepEqual(higherStandaloneConflicted.conflictingCountries, [
      'CN',
      'KR',
    ]);
    assert.equal(higherStandaloneConflicted.provenance, 'regulatory_registry');
    assert.equal(higherStandaloneConflicted.source, 'origin_profile');

    // 4. Higher-trust identifier WITHOUT countryOfOrigin does not block open_catalog standalone
    const nullOriginDistributorDoesNotBlock = resolveCanonicalDisplayOrigin({
      schemaReady: true,
      identifiers: [
        makeId({
          id: '10000000-0000-4000-8000-000000004429',
          countryOfOrigin: null,
          provenance: 'authorized_distributor',
        }),
        makeId({
          id: '10000000-0000-4000-8000-000000004430',
          countryOfOrigin: 'CN',
          provenance: 'open_catalog',
        }),
      ],
      certifications: [],
      originProfile: makeStandalone({
        originStatus: 'resolved',
        countryOfOrigin: 'JP',
        provenance: 'open_catalog',
      }),
    });
    assert.ok(
      nullOriginDistributorDoesNotBlock &&
        nullOriginDistributorDoesNotBlock.status === 'resolved'
    );
    assert.equal(nullOriginDistributorDoesNotBlock.countryOfOrigin, 'JP');
    assert.equal(nullOriginDistributorDoesNotBlock.source, 'origin_profile');
  });

  it('caches default-client getProductOriginProfile via withRateDataCache (300s, product tags), never caches transient errors, and preserves 60s PGRST205 resilience (DOS/Rate#4504)', async () => {
    const prevFetch = globalThis.fetch;
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const origDateNow = Date.now;
    let fakeNow = Date.UTC(2026, 11, 20, 8, 0, 0);
    Date.now = () => fakeNow;

    const masterId = '22222222-2222-4222-8222-222222224504';
    const itemId = '33333333-3333-4333-8333-333333334504';

    type CacheEntry = {
      value: unknown;
      keyParts: readonly string[];
      revalidate: number;
      tags: readonly string[];
    };
    const cacheStore = new Map<string, CacheEntry>();
    let wrapperCalls = 0;

    const fakeCacheWrapper = ((
      fn: (...args: unknown[]) => Promise<unknown>,
      keyParts: readonly string[],
      options: { readonly revalidate: number; readonly tags: readonly string[] }
    ) => {
      wrapperCalls += 1;
      const cacheKey = JSON.stringify(keyParts);
      return async (...args: unknown[]) => {
        const hit = cacheStore.get(cacheKey);
        if (hit) return hit.value;
        // Mirrors Next.js unstable_cache: rejected promises are NOT stored.
        const value = await fn(...args);
        cacheStore.set(cacheKey, {
          value,
          keyParts: [...keyParts],
          revalidate: options.revalidate,
          tags: [...options.tags],
        });
        return value;
      };
    }) as unknown as typeof withRateDataCache;

    let fetchCount = 0;
    let fetchMode: 'ok' | 'transient_500' | 'pgrst205' = 'ok';

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://cache-test.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'cache-test-anon-key';
    resetRateClientForTests();
    resetOriginSchemaCacheForTests();

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCount += 1;
      const url = typeof input === 'string' ? input : input.toString();
      if (fetchMode === 'transient_500') {
        return new Response(
          JSON.stringify({ code: '57014', message: 'statement timeout' }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        );
      }
      if (fetchMode === 'pgrst205') {
        return new Response(
          JSON.stringify({
            code: 'PGRST205',
            message: 'Could not find the table in the schema cache',
          }),
          { status: 404, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('product_identifiers')) {
        return new Response(
          JSON.stringify([
            {
              id: '10000000-0000-4000-8000-000000004504',
              master_product_id: masterId,
              item_id: itemId,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: 'VN',
              gs1_prefix_country: 'VN',
              country_of_origin: 'VN',
              authorized_distributor: null,
              provenance: 'brand_official',
              source_url: null,
              verified_at: '2026-12-01T00:00:00Z',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      // 1. Transient DB error is NOT cached in the 300s Data Cache.
      fetchMode = 'transient_500';
      const { result: failedFirst } = await captureConsoleErrors(() =>
        getProductOriginProfile({
          masterProductId: masterId,
          itemId,
          cacheWrapper: fakeCacheWrapper,
        })
      );
      assert.equal(failedFirst.schemaReady, false);
      assert.equal(cacheStore.size, 0);
      assert.equal(wrapperCalls, 1);
      const countAfterTransient = fetchCount;
      assert.ok(countAfterTransient > 0);

      // 2. Once DB recovers, next call queries DB and stores a 300s cached entry
      //    tagged with RATE_CACHE_TAGS.PRODUCTS + productCacheTag(masterId).
      fetchMode = 'ok';
      const recovered = await getProductOriginProfile({
        masterProductId: masterId,
        itemId,
        cacheWrapper: fakeCacheWrapper,
      });
      assert.equal(recovered.schemaReady, true);
      assert.equal(recovered.identifiers.length, 1);
      assert.equal(recovered.identifiers[0]?.normalizedValue, '8934563138165');
      assert.equal(cacheStore.size, 1);
      const storedEntry = [...cacheStore.values()][0]!;
      assert.equal(storedEntry.revalidate, PRODUCT_ORIGIN_CACHE_REVALIDATE_SEC);
      assert.equal(storedEntry.revalidate, 1800);
      assert.deepEqual(storedEntry.keyParts, [
        'rate-product-origin-profile',
        masterId,
        itemId,
      ]);
      assert.deepEqual(storedEntry.tags, [
        RATE_CACHE_TAGS.PRODUCTS,
        productCacheTag(masterId),
      ]);
      const countAfterOk = fetchCount;
      assert.ok(countAfterOk > countAfterTransient);

      // 3. Subsequent request hits cross-request cache without DB round-trips.
      const cachedHit = await getProductOriginProfile({
        masterProductId: masterId,
        itemId,
        cacheWrapper: fakeCacheWrapper,
      });
      assert.equal(cachedHit.schemaReady, true);
      assert.equal(cachedHit.identifiers[0]?.normalizedValue, '8934563138165');
      assert.equal(fetchCount, countAfterOk);

      // 4. PGRST205 missing-table error is NOT stored in 300s Data Cache and
      //    short-circuits on the 60s TTL before entering cacheWrapper.
      cacheStore.clear();
      wrapperCalls = 0;
      fetchMode = 'pgrst205';
      const missingFirst = await getProductOriginProfile({
        masterProductId: masterId,
        cacheWrapper: fakeCacheWrapper,
      });
      assert.equal(missingFirst.schemaReady, false);
      assert.equal(cacheStore.size, 0);
      assert.equal(wrapperCalls, 1);
      const countAfterMissing = fetchCount;

      // Within 60s TTL: short-circuits BEFORE invoking cacheWrapper or DB.
      fakeNow += ORIGIN_SCHEMA_MISSING_CACHE_TTL_MS - 1;
      const missingShortCircuit = await getProductOriginProfile({
        masterProductId: masterId,
        cacheWrapper: fakeCacheWrapper,
      });
      assert.equal(missingShortCircuit.schemaReady, false);
      assert.equal(wrapperCalls, 1);
      assert.equal(fetchCount, countAfterMissing);

      // After 60s TTL expires: resumes DB query and caches once schema exists.
      fakeNow += 1;
      fetchMode = 'ok';
      const afterTtl = await getProductOriginProfile({
        masterProductId: masterId,
        cacheWrapper: fakeCacheWrapper,
      });
      assert.equal(afterTtl.schemaReady, true);
      assert.equal(wrapperCalls, 2);
      assert.equal(cacheStore.size, 1);

      // 5. Explicit injected client always bypasses cacheWrapper.
      const prevWrapperCalls = wrapperCalls;
      const mockClient = createMockRateClient({
        product_identifiers: { data: [], error: null },
        product_certifications: { data: [], error: null },
      });
      const uncached = await getProductOriginProfile({
        masterProductId: masterId,
        client: mockClient,
        cacheWrapper: fakeCacheWrapper,
      });
      assert.equal(uncached.schemaReady, true);
      assert.equal(wrapperCalls, prevWrapperCalls);
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevKey === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
      resetRateClientForTests();
      resetOriginSchemaCacheForTests();
    }
  });

  it('bypasses 300s Data Cache when optional product_origin_profiles or product_attestations queries fail while still returning live identifiers (DOS/Rate#4514)', async () => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const prevFetch = globalThis.fetch;

    const masterId = '99999999-9999-4999-8999-999999994514';
    const cacheStore = new Map<string, unknown>();
    let failTable:
      | 'product_origin_profiles'
      | 'product_attestations'
      | 'product_origin_profiles_pgrst205'
      | null = 'product_origin_profiles';

    const fakeCacheWrapper = ((
      fn: (...args: unknown[]) => Promise<unknown>,
      keyParts: string[]
    ) => {
      return async (...args: unknown[]) => {
        const key = JSON.stringify({ keyParts, args });
        if (cacheStore.has(key)) {
          return cacheStore.get(key);
        }
        const value = await fn(...args);
        cacheStore.set(key, value);
        return value;
      };
    }) as unknown as typeof import('../../server/rate/cache-tags').withRateDataCache;

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://partial-cache.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'partial-cache-anon-key';
    resetRateClientForTests();
    resetOriginSchemaCacheForTests();

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (
        failTable === 'product_origin_profiles_pgrst205' &&
        url.includes('product_origin_profiles')
      ) {
        return new Response(
          JSON.stringify({
            code: 'PGRST205',
            message: 'Could not find the table in the schema cache',
          }),
          { status: 404, headers: { 'content-type': 'application/json' } }
        );
      }
      if (
        (failTable === 'product_origin_profiles' ||
          failTable === 'product_attestations') &&
        url.includes(failTable)
      ) {
        return new Response(
          JSON.stringify({ code: '57014', message: 'statement timeout' }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('product_identifiers')) {
        return new Response(
          JSON.stringify([
            {
              id: '10000000-0000-4000-8000-000000004514',
              master_product_id: masterId,
              item_id: null,
              identifier_type: 'ean13',
              identifier_value: '8934563138165',
              normalized_value: '8934563138165',
              market_code: 'VN',
              gs1_prefix_country: 'VN',
              country_of_origin: 'VN',
              authorized_distributor: null,
              provenance: 'brand_official',
              source_url: null,
              verified_at: '2026-12-01T00:00:00Z',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('product_origin_profiles')) {
        return new Response(
          JSON.stringify([
            {
              master_product_id: masterId,
              country_of_origin: 'JP',
              origin_status: 'resolved',
              conflicting_countries: [],
              provenance: 'brand_official',
              source_url: null,
              source_listing_count: 3,
              verified_at: '2026-12-10T00:00:00Z',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      // 1. product_origin_profiles transient outage: returns live identifiers, skips 300s Data Cache.
      failTable = 'product_origin_profiles';
      const { result: partialProfile1 } = await captureConsoleErrors(() =>
        getProductOriginProfile({
          masterProductId: masterId,
          cacheWrapper: fakeCacheWrapper,
        })
      );
      assert.equal(partialProfile1.schemaReady, true);
      assert.equal(partialProfile1.identifiers.length, 1);
      assert.equal(partialProfile1.originProfile, null);
      assert.equal(
        cacheStore.size,
        0,
        'partial product_origin_profiles outage must bypass 300s Data Cache'
      );

      // 2. product_attestations transient outage: returns live identifiers + originProfile, skips 300s Data Cache.
      failTable = 'product_attestations';
      const partialProfile2 = await getProductOriginProfile({
        masterProductId: masterId,
        cacheWrapper: fakeCacheWrapper,
      });
      assert.equal(partialProfile2.schemaReady, true);
      assert.equal(partialProfile2.identifiers.length, 1);
      assert.equal(partialProfile2.originProfile?.countryOfOrigin, 'JP');
      assert.equal(partialProfile2.attestation, null);
      assert.equal(
        cacheStore.size,
        0,
        'partial product_attestations outage must bypass 300s Data Cache'
      );

      // 3. Once all tables recover, full profile is stored in 300s Data Cache.
      failTable = null;
      const healthy = await getProductOriginProfile({
        masterProductId: masterId,
        cacheWrapper: fakeCacheWrapper,
      });
      assert.equal(healthy.schemaReady, true);
      assert.equal(healthy.identifiers.length, 1);
      assert.equal(healthy.originProfile?.countryOfOrigin, 'JP');
      assert.equal(cacheStore.size, 1);

      // 4. Confirmed missing optional table (PGRST205) still allows 300s Data Cache
      //    so pre-rollout deployments do not bypass caching on every page load.
      cacheStore.clear();
      resetOriginSchemaCacheForTests();
      failTable = 'product_origin_profiles_pgrst205';
      const preRollout = await getProductOriginProfile({
        masterProductId: masterId,
        cacheWrapper: fakeCacheWrapper,
      });
      assert.equal(preRollout.schemaReady, true);
      assert.equal(preRollout.identifiers.length, 1);
      assert.equal(preRollout.originProfile, null);
      assert.equal(cacheStore.size, 1);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevKey === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
      resetRateClientForTests();
      resetOriginSchemaCacheForTests();
    }
  });
});
