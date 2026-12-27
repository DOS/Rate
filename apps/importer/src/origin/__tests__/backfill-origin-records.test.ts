import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  DEFAULT_ORIGIN_BACKFILL_BATCH_SIZE,
  OriginBackfillExecutionError,
  PRODUCT_IDENTIFIERS_CONFLICT_TARGET,
  PRODUCT_ORIGIN_PROFILES_CONFLICT_TARGET,
  assertZeroPiiBackfillPayload,
  chunkRows,
  createSupabaseOriginBackfillRepository,
  isOriginBackfillDirectExecution,
  normalizeCertNumberForBackfill,
  normalizeSafeSourceUrl,
  parseOriginBackfillCliArgs,
  pgTrimUpperCertNumber,
  planOriginBackfill,
  runOriginBackfill,
  runOriginBackfillCli,
  validateCertificationBackfillRow,
  validateIdentifierBackfillRow,
  validateOriginProfileBackfillRow,
  type OriginBackfillFetchOptions,
  type OriginBackfillListingRecord,
  type OriginBackfillReport,
  type OriginBackfillRepository,
  type ProductCertificationBackfillRow,
  type ProductIdentifierBackfillRow,
  type ProductOriginProfileBackfillRow,
} from '../backfill-origin-records.js';
import {
  BUILTIN_ORIGIN_DRY_RUN_FIXTURES,
  assertZeroPiiSerializedReport,
  auditSerializedOutputForPii,
  collectSensitivePiiProbes,
  runOriginExtractionDryRunCli,
} from '../dry-run-origin-extraction.js';
import {
  DB_CERTIFICATION_VERIFICATION_STATUS,
  DB_EXTRACTED_PROVENANCE,
} from '../product-origin-extractor.js';

const MASTER_1 = '11111111-1111-4111-8111-111111111111';
const MASTER_2 = '22222222-2222-4222-8222-222222222222';
const MASTER_3 = '33333333-3333-4333-8333-333333333333';
const MASTER_ORPHAN = '44444444-4444-4444-8444-444444444444';
const ITEM_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ITEM_DANGLING = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROD_1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PROD_2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function createRecordingRepository(options?: {
  readonly listings?: readonly OriginBackfillListingRecord[];
  readonly identifierDuplicateCount?: number;
  readonly certificationDuplicateCount?: number;
  readonly originProfileDuplicateCount?: number;
  readonly failOnIdentifierChunkIndex?: number;
  readonly failOnCertificationChunkIndex?: number;
  readonly failOnOriginProfileChunkIndex?: number;
  readonly failureMessage?: string;
  readonly nextAfterProductId?: string | null;
  readonly nextAfterMasterId?: string | null;
}) {
  const identifierChunks: (readonly ProductIdentifierBackfillRow[])[] = [];
  const certificationChunks: (readonly ProductCertificationBackfillRow[])[] = [];
  const originProfileChunks: (readonly ProductOriginProfileBackfillRow[])[] = [];
  const fetchOptions: OriginBackfillFetchOptions[] = [];

  const repository: OriginBackfillRepository = {
    async fetchListingRecords(opts) {
      fetchOptions.push(opts);
      const sliced = (options?.listings ?? []).slice(0, opts.limit);
      return {
        records: sliced,
        nextAfterProductId: options?.nextAfterProductId ?? PROD_1,
        nextAfterMasterId: options?.nextAfterMasterId ?? MASTER_2,
        productsExhausted: true,
        mastersExhausted: true,
        skippedOrphanedProducts: 0,
      };
    },
    async upsertIdentifiers(rows) {
      const idx = identifierChunks.length;
      if (options?.failOnIdentifierChunkIndex === idx) {
        throw new Error(options.failureMessage ?? 'simulated identifier chunk failure');
      }
      identifierChunks.push(rows);
      const dupes = Math.min(rows.length, options?.identifierDuplicateCount ?? 0);
      return {
        attempted: rows.length,
        inserted: rows.length - dupes,
        skippedDuplicates: dupes,
      };
    },
    async upsertCertifications(rows) {
      const idx = certificationChunks.length;
      if (options?.failOnCertificationChunkIndex === idx) {
        throw new Error(options.failureMessage ?? 'simulated certification chunk failure');
      }
      certificationChunks.push(rows);
      const dupes = Math.min(rows.length, options?.certificationDuplicateCount ?? 0);
      return {
        attempted: rows.length,
        inserted: rows.length - dupes,
        skippedDuplicates: dupes,
      };
    },
    async upsertOriginProfiles(rows) {
      const idx = originProfileChunks.length;
      if (options?.failOnOriginProfileChunkIndex === idx) {
        throw new Error(options.failureMessage ?? 'simulated origin profile chunk failure');
      }
      originProfileChunks.push(rows);
      const dupes = Math.min(rows.length, options?.originProfileDuplicateCount ?? 0);
      return {
        attempted: rows.length,
        inserted: rows.length - dupes,
        skippedDuplicates: dupes,
      };
    },
  };

  return {
    repository,
    identifierChunks,
    certificationChunks,
    originProfileChunks,
    fetchOptions,
    get fetchLimits() {
      return fetchOptions.map(o => o.limit);
    },
  };
}

function permutations3<T>(items: readonly [T, T, T]): readonly (readonly [T, T, T])[] {
  const [a, b, c] = items;
  return [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ];
}

describe('backfill-origin-records (Phase 2.5 backfill writer & CLI, DOS/Rate#4375)', () => {
  describe('Dry-run by default (zero writes) & schema-exact planning', () => {
    it('performs zero database writes in default dry-run mode even when a repository is supplied', async () => {
      const spy = createRecordingRepository();
      const first = await runOriginBackfill(BUILTIN_ORIGIN_DRY_RUN_FIXTURES, {
        inputSource: 'builtin_fixtures',
        repository: spy.repository,
      });
      const second = await runOriginBackfill(BUILTIN_ORIGIN_DRY_RUN_FIXTURES, {
        inputSource: 'builtin_fixtures',
        repository: spy.repository,
      });

      assert.equal(JSON.stringify(first, null, 2), JSON.stringify(second, null, 2));
      assert.equal(first.mode, 'dry_run');
      assert.equal(first.apply, false);
      assert.equal(first.batch_size, DEFAULT_ORIGIN_BACKFILL_BATCH_SIZE);
      assert.equal(spy.identifierChunks.length, 0);
      assert.equal(spy.certificationChunks.length, 0);
      assert.equal(first.writes.identifier_chunks_executed, 0);
      assert.equal(first.writes.identifier_rows_attempted, 0);
      assert.equal(first.writes.certification_chunks_executed, 0);
      assert.equal(first.writes.certification_rows_attempted, 0);
      assert.ok(first.deduplication.planned_identifier_rows > 0);
      assert.ok(first.deduplication.planned_certification_rows > 0);
      assert.equal(first.zero_pii_audit.passed, true);
      assert.equal(first.zero_pii_audit.planned_payload_checked, true);
      assert.equal(first.zero_pii_audit.report_checked, true);
      assert.equal(first.zero_pii_audit.violation_count, 0);
    });

    it('skips records without a valid master_product_id UUID and maps cluster_id/url/name aliases', () => {
      const plan = planOriginBackfill([
        {
          id: 'missing-master',
          ean: '8934588012112',
          description: 'Xuất xứ: Việt Nam',
        },
        {
          id: 'invalid-master',
          master_product_id: 'not-a-uuid',
          ean: '8934588012112',
        },
        {
          id: 'valid-aliases',
          cluster_id: MASTER_1.toUpperCase(),
          item_id: ITEM_1.toUpperCase(),
          name: 'Gel rửa mặt La Roche-Posay 400ml',
          url: 'https://shop.example.vn/lrp-400ml',
          ean: '3337875597388',
          attributes: [{ name: 'Xuất xứ', value: 'Pháp' }],
          description: 'Số CBMP: 189456/22/cbmp-qld',
        },
        {
          id: 'unsafe-url-cleared',
          master_product_id: MASTER_2,
          source_url: 'https://user:secret@shop.example.vn/item',
          ean: '89345887',
        },
        {
          id: 'no-signals',
          master_product_id: MASTER_3,
          title: 'Sản phẩm chưa có thông tin mã vạch',
        },
      ]);

      assert.equal(plan.input_summary.total_records_received, 5);
      assert.equal(plan.input_summary.skipped_missing_or_invalid_master_id, 2);
      assert.equal(plan.input_summary.records_processed, 3);
      assert.equal(plan.input_summary.skipped_no_extractable_signals, 1);

      const idRow1 = plan.identifiers.find(r => r.master_product_id === MASTER_1);
      assert.ok(idRow1);
      assert.equal(idRow1.item_id, ITEM_1);
      assert.equal(idRow1.identifier_type, 'ean13');
      assert.equal(idRow1.normalized_value, '3337875597388');
      assert.equal(idRow1.gs1_prefix_country, 'FR');
      assert.equal(idRow1.country_of_origin, 'FR');
      assert.equal(idRow1.provenance, DB_EXTRACTED_PROVENANCE);
      assert.equal(idRow1.source_url, 'https://shop.example.vn/lrp-400ml');
      assert.equal(idRow1.verified_at, null);

      const idRow2 = plan.identifiers.find(r => r.master_product_id === MASTER_2);
      assert.ok(idRow2);
      assert.equal(idRow2.source_url, null);

      const certRow = plan.certifications.find(r => r.master_product_id === MASTER_1);
      assert.ok(certRow);
      assert.equal(certRow.item_id, ITEM_1);
      assert.equal(certRow.cert_type, 'vn_cbmp');
      assert.equal(certRow.cert_number, '189456/22/CBMP-QLD');
      assert.equal(certRow.verification_status, DB_CERTIFICATION_VERIFICATION_STATUS);
      assert.equal(certRow.provenance, DB_EXTRACTED_PROVENANCE);
    });

    it('validates source URLs and SQL CHECK constraints strictly', () => {
      assert.equal(
        normalizeSafeSourceUrl('https://rate.vn/products/demo'),
        'https://rate.vn/products/demo'
      );
      assert.equal(normalizeSafeSourceUrl('ftp://rate.vn/file'), null);
      assert.equal(normalizeSafeSourceUrl('javascript:alert(1)'), null);
      assert.equal(normalizeSafeSourceUrl('https://user:pass@rate.vn/p'), null);
      assert.equal(normalizeSafeSourceUrl('https://shop.example.vn/?email=owner@example.vn'), null);
      assert.equal(
        normalizeSafeSourceUrl('https://shop.example.vn/?email=owner%40example.vn'),
        null
      );
      assert.equal(normalizeSafeSourceUrl(`https://rate.vn/${'a'.repeat(1000)}`), null);

      const validIdRow: ProductIdentifierBackfillRow = {
        master_product_id: MASTER_1,
        item_id: null,
        identifier_type: 'ean13',
        identifier_value: '8934588012112',
        normalized_value: '8934588012112',
        market_code: null,
        gs1_prefix_country: 'VN',
        country_of_origin: 'VN',
        provenance: 'open_catalog',
        source_url: 'https://rate.vn/p/1',
        verified_at: null,
      };
      assert.doesNotThrow(() => validateIdentifierBackfillRow(validIdRow));
      assert.throws(() =>
        validateIdentifierBackfillRow({ ...validIdRow, master_product_id: 'bad' })
      );
      assert.throws(() =>
        validateIdentifierBackfillRow({ ...validIdRow, normalized_value: 'ABC12345' })
      );
      assert.throws(() =>
        validateIdentifierBackfillRow({ ...validIdRow, normalized_value: ' 8934588012112 ' })
      );
      assert.throws(() =>
        validateIdentifierBackfillRow({ ...validIdRow, identifier_value: '8934588012112\u0007' })
      );
      assert.throws(() =>
        validateIdentifierBackfillRow({
          ...validIdRow,
          source_url: 'https://shop.example.vn/?contact=owner@example.vn',
        })
      );
      assert.throws(() =>
        validateIdentifierBackfillRow({
          ...validIdRow,
          verified_at: '2026-01-01T00:00:00Z' as unknown as null,
        })
      );
      assert.throws(() =>
        validateIdentifierBackfillRow({
          ...validIdRow,
          provenance: 'brand_official' as unknown as 'open_catalog',
        })
      );

      const validCertRow: ProductCertificationBackfillRow = {
        master_product_id: MASTER_1,
        item_id: null,
        cert_type: 'vn_cbmp',
        cert_number: '189456/22/CBMP-QLD',
        issuing_authority: 'Drug Administration of Vietnam (CBMP-QLD)',
        verification_status: 'format_valid',
        provenance: 'open_catalog',
      };
      assert.doesNotThrow(() => validateCertificationBackfillRow(validCertRow));
      assert.throws(() =>
        validateCertificationBackfillRow({
          ...validCertRow,
          master_product_id: null,
          item_id: null,
        })
      );
      assert.throws(() =>
        validateCertificationBackfillRow({ ...validCertRow, cert_number: '189456/22/cbmp-qld' })
      );
      assert.throws(() =>
        validateCertificationBackfillRow({
          ...validCertRow,
          verification_status: 'authority_matched' as unknown as 'format_valid',
        })
      );
    });
  });

  describe('Deterministic deduplication across multiple listings of the same master_product_id', () => {
    it('deduplicates duplicate identifiers and certifications order-independently, keeping highest confidence/source', () => {
      const listingLow: OriginBackfillListingRecord = {
        id: 'listing-low',
        master_product_id: MASTER_1,
        ean: '8934588012112',
        source_url: 'https://z-shop.example.vn/item-low',
        confidence: 0.4,
        source_priority: 1,
        description: 'Số tiếp nhận đăng ký bản công bố sản phẩm: 5432/2021/ĐKSP',
      };
      const listingHigh: OriginBackfillListingRecord = {
        id: 'listing-high',
        master_product_id: MASTER_1,
        item_id: ITEM_1,
        ean: '8934588012112',
        source_url: 'https://a-official.example.vn/item-high',
        confidence: 0.95,
        source_priority: 2,
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
        description: 'Số tiếp nhận đăng ký bản công bố sản phẩm: 5432/2021/đksp',
      };

      const planForward = planOriginBackfill([listingLow, listingHigh]);
      const planReverse = planOriginBackfill([listingHigh, listingLow]);

      assert.deepEqual(planForward.identifiers, planReverse.identifiers);
      assert.deepEqual(planForward.certifications, planReverse.certifications);
      assert.equal(planForward.deduplication.raw_identifier_candidates, 2);
      assert.equal(planForward.deduplication.planned_identifier_rows, 1);
      assert.equal(planForward.deduplication.duplicate_identifiers_merged, 1);

      const mergedId = planForward.identifiers[0];
      assert.ok(mergedId);
      assert.equal(mergedId.item_id, ITEM_1);
      assert.equal(mergedId.country_of_origin, 'VN');
      assert.equal(mergedId.source_url, 'https://a-official.example.vn/item-high');

      // Both listings share MASTER_1 + same cert number (different case, one null item_id and one ITEM_1):
      // master-level deduplication merges them into 1 canonical certification preserving ITEM_1.
      assert.equal(planForward.certifications.length, 1);
      assert.equal(planForward.certifications[0]?.item_id, ITEM_1);
      assert.equal(planForward.certifications[0]?.cert_number, '5432/2021/ĐKSP');
      assert.equal(planForward.deduplication.duplicate_certifications_merged, 1);
    });

    it('deduplicates certifications sharing the same anchor/type/case-insensitive cert_number', () => {
      const a: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        confidence: 0.3,
        description: 'Số CBMP: 189456/22/cbmp-qld',
      };
      const b: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        confidence: 0.9,
        description: 'Số CBMP: 189456/22/CBMP-QLD',
      };
      const plan = planOriginBackfill([a, b]);
      assert.equal(plan.deduplication.raw_certification_candidates, 2);
      assert.equal(plan.deduplication.planned_certification_rows, 1);
      assert.equal(plan.deduplication.duplicate_certifications_merged, 1);
      assert.equal(plan.certifications[0]?.cert_number, '189456/22/CBMP-QLD');
    });

    it('fails closed on conflicting country_of_origin for equal-strength listings, but lets stronger source win', () => {
      const equalA: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        ean: '8934588012112',
        source_url: 'https://shop-b.example.vn/p',
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
      };
      const equalB: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        ean: '8934588012112',
        source_url: 'https://shop-a.example.vn/p',
        attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
      };

      const equalForward = planOriginBackfill([equalA, equalB]);
      const equalReverse = planOriginBackfill([equalB, equalA]);
      assert.deepEqual(equalForward.identifiers, equalReverse.identifiers);
      assert.equal(equalForward.identifiers[0]?.country_of_origin, null);
      assert.equal(equalForward.identifiers[0]?.source_url, 'https://shop-a.example.vn/p');
      assert.equal(equalForward.deduplication.origin_conflicts_nulled, 1);

      const strongerPlan = planOriginBackfill([
        { ...equalA, confidence: 0.9 },
        { ...equalB, confidence: 0.4 },
      ]);
      assert.equal(strongerPlan.identifiers[0]?.country_of_origin, 'VN');
      assert.equal(strongerPlan.deduplication.origin_conflicts_nulled, 0);
    });

    it('is 100% permutation-invariant across 3+ conflicting listings and never resurrects nulled origins', () => {
      // Case 1: ['VN', 'CN', 'VN'] all equal strength must always fail closed to null.
      const eqVn1: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        ean: '8934588012112',
        source_url: 'https://shop-c.example.vn/p',
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
      };
      const eqCn: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        ean: '8934588012112',
        source_url: 'https://shop-a.example.vn/p',
        attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
      };
      const eqVn2: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        ean: '8934588012112',
        source_url: 'https://shop-b.example.vn/p',
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
      };

      const baselineEq = planOriginBackfill([eqVn1, eqCn, eqVn2]);
      assert.equal(baselineEq.identifiers[0]?.country_of_origin, null);
      assert.equal(baselineEq.identifiers[0]?.source_url, 'https://shop-a.example.vn/p');
      assert.equal(baselineEq.deduplication.origin_conflicts_nulled, 1);
      for (const perm of permutations3([eqVn1, eqCn, eqVn2])) {
        const result = planOriginBackfill(perm);
        assert.deepEqual(result.identifiers, baselineEq.identifiers);
        assert.equal(result.deduplication.origin_conflicts_nulled, 1);
      }

      // Case 2: [Low('CN'), High(null), Low('VN')] must never promote a low-tier origin over a conflict.
      const lowCn: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        ean: '8934588012112',
        confidence: 0.4,
        source_priority: 1,
        attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
      };
      const highNull: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        item_id: ITEM_1,
        ean: '8934588012112',
        confidence: 0.95,
        source_priority: 2,
        source_url: 'https://official.example.vn/p',
      };
      const lowVn: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        ean: '8934588012112',
        confidence: 0.4,
        source_priority: 1,
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
      };

      const baselineMixed = planOriginBackfill([lowCn, highNull, lowVn]);
      assert.equal(baselineMixed.identifiers[0]?.country_of_origin, null);
      assert.equal(baselineMixed.identifiers[0]?.item_id, ITEM_1);
      assert.equal(baselineMixed.identifiers[0]?.source_url, 'https://official.example.vn/p');
      assert.equal(baselineMixed.deduplication.origin_conflicts_nulled, 1);
      for (const perm of permutations3([lowCn, highNull, lowVn])) {
        const result = planOriginBackfill(perm);
        assert.deepEqual(result.identifiers, baselineMixed.identifiers);
        assert.equal(result.deduplication.origin_conflicts_nulled, 1);
      }

      // Case 3: [High('VN'), Low('CN'), Low('US')] lets the unambiguous higher tier win.
      const highVn: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        ean: '8934588012112',
        confidence: 0.95,
        source_priority: 2,
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
      };
      const lowUs: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        ean: '8934588012112',
        confidence: 0.4,
        source_priority: 1,
        attributes: [{ name: 'Xuất xứ', value: 'Mỹ' }],
      };
      for (const perm of permutations3([highVn, lowCn, lowUs])) {
        const result = planOriginBackfill(perm);
        assert.equal(result.identifiers[0]?.country_of_origin, 'VN');
        assert.equal(result.deduplication.origin_conflicts_nulled, 0);
      }
    });
  });

  describe('--apply chunked upserts with mocked repository', () => {
    it('chunks planned rows by batchSize and aggregates attempted/inserted/duplicate counts', async () => {
      const records: OriginBackfillListingRecord[] = [
        {
          master_product_id: MASTER_1,
          ean: '8934588012112',
          mpn: 'MYW33VN/A',
          description: 'Số ĐKSP: 5432/2021/ĐKSP\nSố TCB: 01/VINAMILK/2023',
        },
        {
          master_product_id: MASTER_2,
          ean: '4901777284302',
          mpn: 'MW123VN/A',
          description: 'Số CBMP: 189456/22/CBMP-QLD',
        },
      ];
      const spy = createRecordingRepository({
        identifierDuplicateCount: 1,
        certificationDuplicateCount: 1,
      });

      const report = await runOriginBackfill(records, {
        apply: true,
        batchSize: 2,
        inputSource: 'unit_test_batch',
        repository: spy.repository,
      });

      assert.equal(report.mode, 'apply');
      assert.equal(report.apply, true);
      assert.equal(report.batch_size, 2);

      // MASTER_1 emits ean13 + brand_mpn + market_code (3); MASTER_2 emits ean13 + brand_mpn + market_code (3) => 6 total -> 3 chunks of 2
      assert.equal(report.deduplication.planned_identifier_rows, 6);
      assert.deepEqual(
        spy.identifierChunks.map(c => c.length),
        [2, 2, 2]
      );
      assert.equal(report.writes.identifier_chunks_executed, 3);
      assert.equal(report.writes.identifier_rows_attempted, 6);
      assert.equal(report.writes.identifier_rows_inserted, 3);
      assert.equal(report.writes.identifier_rows_skipped_duplicates, 3);

      // 3 certifications -> chunks [2, 1]
      assert.equal(report.deduplication.planned_certification_rows, 3);
      assert.deepEqual(
        spy.certificationChunks.map(c => c.length),
        [2, 1]
      );
      assert.equal(report.writes.certification_chunks_executed, 2);
      assert.equal(report.writes.certification_rows_attempted, 3);
      assert.equal(report.writes.certification_rows_inserted, 1);
      assert.equal(report.writes.certification_rows_skipped_duplicates, 2);
    });

    it('fails closed when apply=true is requested without a repository or with invalid batchSize', async () => {
      await assert.rejects(
        () => runOriginBackfill([], { apply: true }),
        /OriginBackfillRepository is required/
      );
      await assert.rejects(() => runOriginBackfill([], { batchSize: 0 }), RangeError);
      await assert.rejects(() => runOriginBackfill([], { batchSize: 501 }), RangeError);
      assert.throws(() => chunkRows([], 0), RangeError);
    });

    it('emits a Zero-PII-audited partial_failure report when an --apply chunk fails mid-run', async () => {
      const records: OriginBackfillListingRecord[] = [
        {
          master_product_id: MASTER_1,
          ean: '8934588012112',
          description: 'Số ĐKSP: 5432/2021/ĐKSP',
        },
        {
          master_product_id: MASTER_2,
          ean: '4901777284302',
          description: 'Số CBMP: 189456/22/CBMP-QLD',
        },
      ];
      const spy = createRecordingRepository({
        failOnIdentifierChunkIndex: 1,
        failureMessage: 'db error for user@example.vn phone 0909123456',
      });

      let caught: unknown = null;
      try {
        await runOriginBackfill(records, {
          apply: true,
          batchSize: 1,
          afterProductId: PROD_1,
          afterMasterId: MASTER_1,
          nextAfterProductId: PROD_2,
          nextAfterMasterId: MASTER_2,
          productsExhausted: true,
          mastersExhausted: true,
          inputSource: 'partial_fail_test',
          repository: spy.repository,
        });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof OriginBackfillExecutionError);
      assert.equal(caught.partialReport.status, 'partial_failure');
      assert.deepEqual(caught.partialReport.cursors, {
        after_product_id: PROD_1,
        after_master_id: MASTER_1,
        next_after_product_id: PROD_1,
        next_after_master_id: MASTER_1,
        products_exhausted: false,
        masters_exhausted: false,
      });
      assert.equal(caught.partialReport.writes.identifier_chunks_executed, 1);
      assert.equal(caught.partialReport.writes.identifier_rows_inserted, 1);
      assert.equal(caught.partialReport.writes.certification_chunks_executed, 0);
      assert.deepEqual(caught.partialReport.failure, {
        table: 'product_identifiers',
        chunk_index: 1,
        chunk_size: 1,
        message: 'db error for <redacted-email> phone <redacted-digits>',
      });
      assert.equal(caught.partialReport.zero_pii_audit.passed, true);
      assert.ok(!JSON.stringify(caught.partialReport).includes('user@example.vn'));
      assert.ok(!JSON.stringify(caught.partialReport).includes('0909123456'));

      // CLI also emits the audited partial report to --json-out and stdout before rethrowing.
      let cliOut = '';
      let cliFileOut = '';
      await assert.rejects(
        () =>
          runOriginBackfillCli(
            ['--from-db', '--batch-size', '1', '--apply', '--json-out', 'reports/partial.json'],
            {
              createRepository: async () =>
                createRecordingRepository({
                  listings: records,
                  failOnCertificationChunkIndex: 1,
                  failureMessage: 'connection reset by peer',
                }).repository,
              mkdirSync: () => {},
              writeFileSync: (_p, data) => {
                cliFileOut = data;
              },
              writeStdout: chunk => {
                cliOut += chunk;
              },
            }
          ),
        OriginBackfillExecutionError
      );
      assert.ok(cliOut.includes('"status": "partial_failure"'));
      assert.ok(cliOut.includes('"table": "product_certifications"'));
      assert.equal(cliFileOut, cliOut);
    });
  });

  describe('Adversarial Zero-PII enforcement (IMEI, serial, 12-digit MST/CCCD, phone, email)', () => {
    it('rejects all adversarial PII payloads without emitting any rows or echoing raw PII', async () => {
      const spy = createRecordingRepository();
      const secrets = [
        '490154203237518',
        '3567890123456789',
        'C02ZN123MD6R',
        '079092001233',
        '001095012343',
        '0301234567-001',
        '18001068',
        '0909123456',
        'seller.private@example.vn',
      ];
      const adversarialRecord: OriginBackfillListingRecord = {
        id: 'adv-pii',
        master_product_id: MASTER_1,
        barcode: '0301234567-001',
        mpn: 'seller.private@example.vn',
        attributes: [
          { name: 'IMEI', value: '490154203237518' },
          { name: 'IMEISV', value: '3567890123456789' },
          { name: 'Serial Number', value: 'C02ZN123MD6R' },
          { name: 'MST cá nhân', value: '079092001233' },
          { name: 'CCCD', value: '001095012343' },
          { name: 'Hotline', value: '18001068' },
          { name: 'Số điện thoại', value: '0909123456' },
          { name: 'Email liên hệ', value: 'seller.private@example.vn' },
        ],
        description: [
          'IMEI: 490154203237518',
          'Serial No: C02ZN123MD6R',
          'MST hộ kinh doanh: 079092001233',
          'CCCD: 001095012343',
          'Hotline: 18001068 | SĐT: 0909123456',
          'Email: seller.private@example.vn',
        ].join('\n'),
        forbidden_pii_probes: secrets,
      };

      const report = await runOriginBackfill([adversarialRecord], {
        apply: true,
        repository: spy.repository,
      });

      assert.equal(report.deduplication.planned_identifier_rows, 0);
      assert.equal(report.deduplication.planned_certification_rows, 0);
      assert.equal(spy.identifierChunks.length, 0);
      assert.equal(spy.certificationChunks.length, 0);
      assert.equal(report.zero_pii_audit.passed, true);
      assert.ok(report.rejections.zero_pii_total >= 6);

      const serialized = JSON.stringify(report);
      for (const secret of secrets) {
        assert.ok(!serialized.includes(secret), 'Serialized report must never contain raw PII');
      }
      assert.equal(assertZeroPiiSerializedReport(serialized, secrets).passed, true);
    });

    it('fails closed BEFORE any DB write when a 12-digit personal MST probe slips into a barcode field', async () => {
      // 079092001233 passes UPC-A Mod-10 checksum, so if an adversary places it in `barcode`
      // without a sensitive field label AND also lists it under `MST cá nhân`, the probe-backed
      // Zero-PII payload gate MUST catch it and abort with ZERO writes.
      const spy = createRecordingRepository();
      const poisonedRecord: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        barcode: '079092001233',
        attributes: [{ name: 'MST cá nhân', value: '079092001233' }],
      };

      await assert.rejects(
        () =>
          runOriginBackfill([poisonedRecord], {
            apply: true,
            repository: spy.repository,
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Zero-PII audit failed/);
          assert.ok(!err.message.includes('079092001233'), 'Error must never echo raw MST/CCCD');
          return true;
        }
      );

      assert.equal(spy.identifierChunks.length, 0);
      assert.equal(spy.certificationChunks.length, 0);
    });

    it('detects raw email patterns in serialized reports (including inside source_url) and planned payloads', () => {
      const emailAudit = auditSerializedOutputForPii(
        JSON.stringify({ leak: 'owner.contact@example.vn' })
      );
      assert.equal(emailAudit.passed, false);
      assert.ok(emailAudit.violation_categories.includes('raw_email_pattern'));

      const urlEmailAudit = auditSerializedOutputForPii(
        JSON.stringify({ source_url: 'https://shop.example.vn/?contact=owner@example.vn' })
      );
      assert.equal(urlEmailAudit.passed, false);
      assert.ok(urlEmailAudit.violation_categories.includes('raw_email_pattern'));

      assert.throws(
        () =>
          assertZeroPiiBackfillPayload(
            [
              {
                master_product_id: MASTER_1,
                item_id: null,
                identifier_type: 'brand_mpn',
                identifier_value: 'contact@example.vn',
                normalized_value: 'contact@example.vn',
                market_code: null,
                gs1_prefix_country: null,
                country_of_origin: null,
                provenance: 'open_catalog',
                source_url: null,
                verified_at: null,
              },
            ],
            []
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(!err.message.includes('contact@example.vn'));
          return true;
        }
      );
    });
  });

  describe('Concrete Supabase repository adapter (100% offline mocked client)', () => {
    it('scopes to rate schema, filters origin=crawl, validates item_id FKs, pre-filters certs, and handles 23505 race fallback', async () => {
      const calls: Array<{
        table: string;
        op: string;
        payload?: unknown;
        options?: unknown;
        eqFilters?: ReadonlyArray<readonly [string, unknown]>;
        gtId?: string;
      }> = [];
      let schemaRequested: string | null = null;
      let simulateCertRaceOnce = false;

      const mockRateClient = {
        from(table: string) {
          return {
            upsert(payload: unknown, options?: unknown) {
              calls.push({ table, op: 'upsert', payload, options });
              return {
                select() {
                  const rows = Array.isArray(payload) ? payload : [];
                  return Promise.resolve({
                    data: rows.slice(0, Math.max(0, rows.length - 1)).map((_, idx) => ({
                      id: `row-${idx}`,
                    })),
                    error: null,
                  });
                },
              };
            },
            insert(payload: unknown) {
              calls.push({ table, op: 'insert', payload });
              return {
                select() {
                  const rows = Array.isArray(payload) ? payload : [];
                  if (table === 'product_certifications' && simulateCertRaceOnce) {
                    if (rows.length > 1) {
                      return Promise.resolve({
                        data: null,
                        error: {
                          code: '23505',
                          message: 'duplicate key value violates unique constraint',
                        },
                      });
                    }
                    const single = rows[0] as ProductCertificationBackfillRow | undefined;
                    if (single?.cert_number === '189456/22/CBMP-QLD') {
                      return Promise.resolve({
                        data: null,
                        error: { code: '23505', message: 'duplicate key' },
                      });
                    }
                  }
                  return Promise.resolve({
                    data: rows.map((_, idx) => ({ id: `ins-${idx}` })),
                    error: null,
                  });
                },
              };
            },
            select() {
              const state: {
                eqFilters: Array<readonly [string, unknown]>;
                inIds?: string[];
                gtId?: string;
                limit?: number;
              } = { eqFilters: [] };
              const builder = {
                eq(col: string, val: unknown) {
                  state.eqFilters.push([col, val]);
                  return builder;
                },
                is() {
                  return builder;
                },
                not() {
                  return builder;
                },
                gt(_col: string, val: string) {
                  state.gtId = val;
                  return builder;
                },
                in(_col: string, vals: string[]) {
                  state.inIds = vals;
                  calls.push({ table, op: 'select-in', payload: vals });
                  if (table === 'items') {
                    // Only ITEM_1 exists; ITEM_DANGLING is missing and must be nulled.
                    return Promise.resolve({
                      data: vals.includes(ITEM_1) ? [{ id: ITEM_1 }] : [],
                      error: null,
                    });
                  }
                  if (
                    table === 'products' ||
                    table === 'product_certifications' ||
                    table === 'product_identifiers'
                  ) {
                    // Keyset-paginated lookup chains `.in(...).order('id').limit(...)`.
                    return builder;
                  }
                  if (table === 'master_products') {
                    const knownMasters = [
                      {
                        id: MASTER_1,
                        item_id: ITEM_1,
                        specifications: { 'Mã vạch': '8934588012112' },
                      },
                      {
                        id: MASTER_2,
                        item_id: ITEM_DANGLING,
                        specifications: { 'EAN-13': '3337875597388' },
                      },
                      {
                        id: MASTER_3,
                        item_id: null,
                        specifications: {},
                      },
                    ];
                    return Promise.resolve({
                      data: knownMasters.filter(m => vals.includes(m.id)),
                      error: null,
                    });
                  }
                  return Promise.resolve({ data: [], error: null });
                },
                order() {
                  return builder;
                },
                limit(n: number) {
                  state.limit = n;
                  calls.push({
                    table,
                    op: state.inIds ? 'select-in-page' : 'select-page',
                    eqFilters: [...state.eqFilters],
                    gtId: state.gtId,
                  });
                  if (table === 'products') {
                    const allProducts = [
                      {
                        id: PROD_1,
                        cluster_id: MASTER_1,
                        item_id: null,
                        title: 'Listing 1 VN/A',
                        description: 'Số ĐKSP: 5432/2021/ĐKSP',
                        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
                        url: 'https://shop.example.vn/p1',
                      },
                      {
                        id: PROD_2,
                        cluster_id: MASTER_ORPHAN,
                        item_id: null,
                        title: 'Orphaned listing pointing to deleted master',
                        description: 'Số CBMP: 999999/22/CBMP-QLD',
                        attributes: [],
                        url: 'https://shop.example.vn/orphan',
                      },
                    ];
                    const byCluster = state.inIds
                      ? allProducts.filter(p => state.inIds!.includes(p.cluster_id))
                      : allProducts;
                    const filtered = state.gtId
                      ? byCluster.filter(p => p.id > state.gtId!)
                      : byCluster;
                    return Promise.resolve({
                      data: filtered.slice(0, n),
                      error: null,
                    });
                  }
                  if (table === 'master_products') {
                    const allMasters = [
                      {
                        id: MASTER_1,
                        item_id: ITEM_1,
                        name: 'Master 1',
                        description: null,
                        specifications: {},
                      },
                      {
                        id: MASTER_2,
                        item_id: ITEM_DANGLING,
                        name: 'Master 2 Only',
                        description: 'Số CBMP: 189456/22/CBMP-QLD',
                        specifications: { 'EAN-13': '3337875597388' },
                      },
                    ];
                    const filtered = state.gtId
                      ? allMasters.filter(m => m.id > state.gtId!)
                      : allMasters;
                    return Promise.resolve({
                      data: filtered.slice(0, n),
                      error: null,
                    });
                  }
                  if (table === 'product_certifications') {
                    // Simulate MASTER_1's ĐKSP cert already existing in DB (different case).
                    const inIds = state.inIds ?? [];
                    const existing = inIds.includes(MASTER_1)
                      ? [
                          {
                            id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
                            master_product_id: MASTER_1,
                            item_id: ITEM_1,
                            cert_type: 'vn_attp_dksp',
                            cert_number: '5432/2021/đksp',
                          },
                        ]
                      : [];
                    const filtered = state.gtId
                      ? existing.filter(r => r.id > state.gtId!)
                      : existing;
                    return Promise.resolve({
                      data: filtered.slice(0, n),
                      error: null,
                    });
                  }
                  return Promise.resolve({ data: [], error: null });
                },
              };
              return builder;
            },
          };
        },
      };

      const rootClient = {
        schema(name: string) {
          schemaRequested = name;
          return mockRateClient;
        },
      } as unknown as SupabaseClient;

      const repo = createSupabaseOriginBackfillRepository(rootClient);
      assert.equal(schemaRequested, 'rate');

      // Page 1 with limit=1: takes PROD_1 and hydrates MASTER_1 at source_priority: 2
      // (keeping PROD_1 specifications null so listing vs master origins never collide intra-record).
      const page1 = await repo.fetchListingRecords!({ limit: 1 });
      assert.equal(page1.records.length, 2);
      assert.equal(page1.records[0]?.master_product_id, MASTER_1);
      assert.equal(page1.records[0]?.source_priority, 1);
      assert.equal(page1.records[0]?.specifications, null);
      assert.equal(page1.records[1]?.master_product_id, MASTER_1);
      assert.equal(page1.records[1]?.source_priority, 2);
      assert.equal(page1.nextAfterProductId, PROD_1);
      assert.equal(page1.productsExhausted, false);

      // Page 2 resumes from page1.nextAfterProductId: scans PROD_2 (orphaned, skipped), tops up MASTER_1/MASTER_2.
      const page2 = await repo.fetchListingRecords!({
        limit: 5,
        afterProductId: page1.nextAfterProductId,
      });
      assert.equal(page2.skippedOrphanedProducts, 1);
      assert.equal(page2.nextAfterProductId, PROD_2);
      assert.equal(page2.productsExhausted, true);
      assert.equal(page2.nextAfterMasterId, MASTER_2);
      assert.equal(page2.mastersExhausted, true);

      // Full single scan with limit=5: skips PROD_2 (orphaned master) and yields PROD_1 + MASTER_1 (top-up) + MASTER_2.
      const fetched = await repo.fetchListingRecords!({ limit: 5 });
      assert.equal(fetched.records.length, 3);
      assert.equal(fetched.skippedOrphanedProducts, 1);
      assert.equal(fetched.records[0]?.master_product_id, MASTER_1);
      assert.equal(fetched.records[0]?.item_id, ITEM_1);
      assert.equal(fetched.records[1]?.master_product_id, MASTER_1);
      assert.equal(fetched.records[2]?.master_product_id, MASTER_2);
      assert.equal(fetched.records[2]?.item_id, ITEM_DANGLING);
      assert.equal(fetched.nextAfterProductId, PROD_2);
      assert.equal(fetched.nextAfterMasterId, MASTER_2);
      assert.equal(fetched.productsExhausted, true);
      assert.equal(fetched.mastersExhausted, true);

      // Verify rate.products query enforces `.eq('origin', 'crawl')`.
      const productsPageCall = calls.find(c => c.table === 'products' && c.op === 'select-page');
      assert.deepEqual(productsPageCall?.eqFilters, [['origin', 'crawl']]);

      // Verify cursor forwarding works on --from-db resume.
      await repo.fetchListingRecords!({
        limit: 5,
        afterProductId: PROD_1,
        afterMasterId: MASTER_1,
      });
      const resumedProductsCall = calls
        .filter(c => c.table === 'products' && c.op === 'select-page')
        .at(-1);
      assert.equal(resumedProductsCall?.gtId, PROD_1);
      const resumedMasterCall = calls
        .filter(c => c.table === 'master_products' && c.op === 'select-page')
        .at(-1);
      assert.equal(resumedMasterCall?.gtId, MASTER_1);

      const plan = planOriginBackfill(fetched.records);
      const idRes = await repo.upsertIdentifiers(plan.identifiers);
      const certRes = await repo.upsertCertifications(plan.certifications);

      // Also verify upsertIdentifiers / upsertCertifications skip dangling master_product_id rows cleanly.
      const orphanIdRes = await repo.upsertIdentifiers([
        {
          master_product_id: MASTER_ORPHAN,
          item_id: null,
          identifier_type: 'ean13',
          identifier_value: '8934588012112',
          normalized_value: '8934588012112',
          market_code: null,
          gs1_prefix_country: 'VN',
          country_of_origin: 'VN',
          provenance: 'open_catalog',
          source_url: null,
          verified_at: null,
        },
      ]);
      assert.deepEqual(orphanIdRes, {
        attempted: 1,
        inserted: 0,
        skippedDuplicates: 0,
        skippedOrphaned: 1,
        skippedCrossMasterConflicts: 0,
      });

      const orphanCertRes = await repo.upsertCertifications([
        {
          master_product_id: MASTER_ORPHAN,
          item_id: null,
          cert_type: 'vn_cbmp',
          cert_number: '999999/22/CBMP-QLD',
          issuing_authority: 'Drug Administration of Vietnam (CBMP-QLD)',
          verification_status: 'format_valid',
          provenance: 'open_catalog',
        },
      ]);
      assert.deepEqual(orphanCertRes, {
        attempted: 1,
        inserted: 0,
        skippedDuplicates: 0,
        skippedOrphaned: 1,
      });

      assert.equal(idRes.attempted, plan.identifiers.length);
      assert.equal(idRes.inserted, plan.identifiers.length - 1);
      assert.equal(idRes.skippedDuplicates, 1);

      // Verify dangling ITEM_DANGLING was nulled out before writing to product_identifiers.
      const idUpsertCall = calls.find(c => c.table === 'product_identifiers' && c.op === 'upsert');
      assert.deepEqual(idUpsertCall?.options, {
        onConflict: PRODUCT_IDENTIFIERS_CONFLICT_TARGET,
        ignoreDuplicates: true,
      });
      const writtenIdRows = idUpsertCall?.payload as ProductIdentifierBackfillRow[];
      assert.ok(writtenIdRows.some(r => r.master_product_id === MASTER_1 && r.item_id === ITEM_1));
      assert.ok(writtenIdRows.some(r => r.master_product_id === MASTER_2 && r.item_id === null));

      // Verify product_certifications NEVER calls .upsert() without onConflict;
      // it pre-filters MASTER_1's existing ĐKSP cert and bulk-inserts only MASTER_2's CBMP cert (with item_id nulled).
      assert.equal(
        calls.filter(c => c.table === 'product_certifications' && c.op === 'upsert').length,
        0
      );
      const certInsertCall = calls.find(
        c => c.table === 'product_certifications' && c.op === 'insert'
      );
      const insertedCerts = certInsertCall?.payload as ProductCertificationBackfillRow[];
      assert.equal(insertedCerts.length, 1);
      assert.equal(insertedCerts[0]?.master_product_id, MASTER_2);
      assert.equal(insertedCerts[0]?.item_id, null);
      assert.equal(certRes.attempted, 2);
      assert.equal(certRes.inserted, 1);
      assert.equal(certRes.skippedDuplicates, 1);

      // Verify 23505 concurrent-race fallback inserts non-conflicting rows one by one.
      simulateCertRaceOnce = true;
      const raceRes = await repo.upsertCertifications([
        {
          master_product_id: MASTER_2,
          item_id: null,
          cert_type: 'vn_cbmp',
          cert_number: '189456/22/CBMP-QLD',
          issuing_authority: 'Drug Administration of Vietnam (CBMP-QLD)',
          verification_status: 'format_valid',
          provenance: 'open_catalog',
        },
        {
          master_product_id: MASTER_3,
          item_id: null,
          cert_type: 'vn_attp_self_decl',
          cert_number: '01/VINAMILK/2023',
          issuing_authority: 'Self-Declaration (TCB)',
          verification_status: 'format_valid',
          provenance: 'open_catalog',
        },
      ]);
      assert.equal(raceRes.attempted, 2);
      assert.equal(raceRes.inserted, 1);
      assert.equal(raceRes.skippedDuplicates, 1);
    });
  });

  describe('CLI argument parsing, execution, and --json-out safety', () => {
    it('parses valid CLI flags and rejects invalid/unsafe flag combinations', () => {
      assert.deepEqual(parseOriginBackfillCliArgs([]), {
        ok: true,
        help: false,
        inputPath: null,
        fromDb: false,
        limit: null,
        batchSize: DEFAULT_ORIGIN_BACKFILL_BATCH_SIZE,
        afterProductId: null,
        afterMasterId: null,
        apply: false,
        jsonOutPath: null,
        compact: false,
      });

      assert.deepEqual(
        parseOriginBackfillCliArgs([
          '--',
          '--input',
          'fixtures.json',
          '--limit',
          '50',
          '--batch-size=25',
          '--apply',
          '--json-out',
          'out/report.json',
          '--compact',
        ]),
        {
          ok: true,
          help: false,
          inputPath: 'fixtures.json',
          fromDb: false,
          limit: 50,
          batchSize: 25,
          afterProductId: null,
          afterMasterId: null,
          apply: true,
          jsonOutPath: 'out/report.json',
          compact: true,
        }
      );

      assert.deepEqual(
        parseOriginBackfillCliArgs([
          '--from-db',
          '--after-product-id',
          PROD_1.toUpperCase(),
          '--after-master-id',
          MASTER_1.toUpperCase(),
          '--apply',
        ]),
        {
          ok: true,
          help: false,
          inputPath: null,
          fromDb: true,
          limit: null,
          batchSize: DEFAULT_ORIGIN_BACKFILL_BATCH_SIZE,
          afterProductId: PROD_1,
          afterMasterId: MASTER_1,
          apply: true,
          jsonOutPath: null,
          compact: false,
        }
      );

      assert.equal(parseOriginBackfillCliArgs(['--from-db', '--apply']).ok, true);
      assert.equal(parseOriginBackfillCliArgs(['--apply']).ok, false);
      assert.equal(parseOriginBackfillCliArgs(['--input', '--apply']).ok, false);
      assert.equal(parseOriginBackfillCliArgs(['--input', 'a.json', '--from-db']).ok, false);
      assert.equal(parseOriginBackfillCliArgs(['--after-product-id', PROD_1]).ok, false);
      assert.equal(
        parseOriginBackfillCliArgs(['--from-db', '--after-product-id', 'bad']).ok,
        false
      );
      assert.equal(parseOriginBackfillCliArgs(['--batch-size', '0']).ok, false);
      assert.equal(parseOriginBackfillCliArgs(['--batch-size', '501']).ok, false);
      assert.equal(parseOriginBackfillCliArgs(['--limit', '0']).ok, false);
      assert.equal(parseOriginBackfillCliArgs(['--apply', '--apply']).ok, false);
      assert.equal(parseOriginBackfillCliArgs(['--unknown']).ok, false);
      assert.equal(parseOriginBackfillCliArgs(['bad\u0000arg']).ok, false);
    });

    it('runs CLI for --input dry-run, --json-out, --from-db --apply, and --help cleanly', async () => {
      let stdout = '';
      let writtenPath = '';
      let writtenContent = '';
      let probedCount = 0;

      const dryReport = await runOriginBackfillCli(
        ['--input', 'snapshot.json', '--json-out', 'reports/backfill.json', '--compact'],
        {
          statSync: p => ({
            isFile: () => p.endsWith('snapshot.json'),
            isDirectory: () => false,
            size: 256,
          }),
          readFileSync: () =>
            JSON.stringify([
              {
                id: 'snap-1',
                master_product_id: MASTER_1,
                ean: '3337875597388',
                attributes: [
                  { name: 'Xuất xứ', value: 'Pháp' },
                  { name: 'IMEI', value: '490154203237518' },
                ],
                description: 'Số CBMP: 189456/22/CBMP-QLD\nEmail: hidden@example.vn',
              },
            ]),
          mkdirSync: () => {},
          writeFileSync: (filePath, data) => {
            writtenPath = filePath;
            writtenContent = data;
          },
          writeStdout: chunk => {
            stdout += chunk;
          },
          assertZeroPii: (serialized, probes) => {
            probedCount = probes?.length ?? 0;
            return assertZeroPiiSerializedReport(serialized, probes);
          },
        }
      );

      assert.ok(dryReport);
      assert.equal(dryReport.mode, 'dry_run');
      assert.equal(dryReport.input_source, 'file:snapshot.json');
      assert.equal(dryReport.writes.identifier_chunks_executed, 0);
      assert.ok(probedCount >= 2);
      assert.ok(writtenPath.endsWith(path.join('reports', 'backfill.json')));
      assert.equal(writtenContent, stdout);

      // --from-db --apply executes chunked writes via injected repository
      const spy = createRecordingRepository({
        listings: [
          {
            master_product_id: MASTER_1,
            ean: '8934588012112',
            description: 'Số ĐKSP: 5432/2021/ĐKSP',
          },
          {
            master_product_id: MASTER_2,
            ean: '4901777284302',
            description: 'Số CBMP: 189456/22/CBMP-QLD',
          },
        ],
      });
      let applyOut = '';
      const applyReport = await runOriginBackfillCli(
        ['--from-db', '--limit', '10', '--batch-size', '1', '--apply'],
        {
          createRepository: async () => spy.repository,
          writeStdout: chunk => {
            applyOut += chunk;
          },
        }
      );
      assert.ok(applyReport);
      assert.equal(applyReport.mode, 'apply');
      assert.equal(applyReport.input_source, 'supabase:rate');
      assert.deepEqual(applyReport.cursors, {
        after_product_id: null,
        after_master_id: null,
        next_after_product_id: PROD_1,
        next_after_master_id: MASTER_2,
        products_exhausted: true,
        masters_exhausted: true,
      });
      assert.deepEqual(spy.fetchLimits, [10]);
      assert.equal(spy.identifierChunks.length, 2);
      assert.equal(spy.certificationChunks.length, 2);
      assert.ok(applyOut.includes('"mode": "apply"'));

      let helpOut = '';
      const helpRes = await runOriginBackfillCli(['--help'], {
        writeStdout: chunk => {
          helpOut += chunk;
        },
      });
      assert.equal(helpRes, null);
      assert.ok(helpOut.includes('Usage: origin:backfill'));
    });

    it('detects direct execution accurately and never triggers CLI on import', () => {
      const thisFile = fileURLToPath(import.meta.url);
      const targetModulePath = path.resolve(
        path.dirname(thisFile),
        '../backfill-origin-records.ts'
      );
      const targetUrl = pathToFileURL(targetModulePath).href;

      assert.equal(isOriginBackfillDirectExecution(thisFile, targetUrl), false);
      assert.equal(isOriginBackfillDirectExecution(targetModulePath, targetUrl), true);
      assert.equal(isOriginBackfillDirectExecution(undefined, targetUrl), false);
    });
  });

  describe('Wave 58S nit fix: dry-run-origin-extraction.ts raw-probe secondary assertion', () => {
    it('passes harvested raw PII probes from the input set into the secondary assertZeroPiiSerializedReport call', () => {
      let capturedProbes: readonly string[] | undefined;
      let stdout = '';

      const report = runOriginExtractionDryRunCli(['--input', 'pii-fixture.json', '--compact'], {
        statSync: () => ({ isFile: () => true, size: 512 }),
        readFileSync: () =>
          JSON.stringify([
            {
              id: 'probe-check-1',
              ean: '8934588012112',
              attributes: [
                { name: 'IMEI', value: '490154203237518' },
                { name: 'MST cá nhân', value: '079092001233' },
                { name: 'Serial Number', value: 'C02ZN123MD6R' },
                { name: 'Email', value: 'audit-probe@example.vn' },
              ],
              description: 'CCCD: 001095012343\nHotline: 18001068',
              forbidden_pii_probes: ['CUSTOM-SECRET-9988'],
            },
          ]),
        writeStdout: chunk => {
          stdout += chunk;
        },
        assertZeroPii: (serialized, probes) => {
          capturedProbes = probes;
          return assertZeroPiiSerializedReport(serialized, probes);
        },
      });

      assert.ok(report);
      assert.ok(stdout.includes('"mode":"dry_run_read_only"'));
      assert.ok(Array.isArray(capturedProbes));
      for (const expectedProbe of [
        '490154203237518',
        '079092001233',
        '001095012343',
        'C02ZN123MD6R',
        '18001068',
        'audit-probe@example.vn',
        'CUSTOM-SECRET-9988',
      ]) {
        assert.ok(
          capturedProbes.includes(expectedProbe),
          `Expected secondary CLI Zero-PII assertion to receive raw probe`
        );
      }

      const helperProbes = collectSensitivePiiProbes([
        {
          attributes: [{ name: 'Email', value: 'helper@example.vn' }],
          description: 'CCCD: 001095012343',
        },
      ]);
      assert.ok(helperProbes.includes('helper@example.vn'));
      assert.ok(helperProbes.includes('001095012343'));
    });
  });

  describe('Wave 58T Opus P1/P2 fixes: cross-master GTIN guard & PG trim alignment (DOS/Rate#4380)', () => {
    it('drops all conflicting rows with cross_master_gtin_conflict when distinct masters claim the same or equivalent GTIN', () => {
      const recA: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        ean: '8934588012112',
        mpn: 'MYW33VN/A',
      };
      const recB: OriginBackfillListingRecord = {
        master_product_id: MASTER_2,
        ean: '8934588012112',
        mpn: 'MW123VN/A',
      };
      const recC: OriginBackfillListingRecord = {
        master_product_id: MASTER_3,
        ean: '4901777284302',
      };

      const planForward = planOriginBackfill([recA, recB, recC]);
      const planReverse = planOriginBackfill([recC, recB, recA]);
      assert.deepEqual(planForward.identifiers, planReverse.identifiers);

      // Conflicting GTIN 8934588012112 is dropped for BOTH MASTER_1 and MASTER_2,
      // while MASTER_3's unique GTIN and non-GTIN identifiers (brand_mpn, market_code) remain intact.
      assert.equal(
        planForward.identifiers.some(r => r.normalized_value === '8934588012112'),
        false
      );
      assert.equal(
        planForward.identifiers.some(
          r => r.master_product_id === MASTER_3 && r.normalized_value === '4901777284302'
        ),
        true
      );
      assert.equal(
        planForward.identifiers.some(
          r => r.master_product_id === MASTER_1 && r.identifier_type === 'brand_mpn'
        ),
        true
      );
      assert.equal(
        planForward.identifiers.some(
          r => r.master_product_id === MASTER_2 && r.identifier_type === 'brand_mpn'
        ),
        true
      );
      assert.equal(planForward.deduplication.cross_master_gtin_conflicts_dropped, 2);
      assert.equal(planForward.rejections.by_reason.cross_master_gtin_conflict, 2);
      assert.equal(planForward.rejections.total, 2);

      // Equivalent zero-padded GTIN representations across barcode types (upc_a vs ean13, ean8 vs gtin14)
      // on distinct masters must also fail closed and drop both rows.
      const equivalentConflict = planOriginBackfill([
        { master_product_id: MASTER_1, upc: '036000291452' },
        { master_product_id: MASTER_2, ean: '0036000291452' },
        { master_product_id: MASTER_1, ean: '96385074' },
        { master_product_id: MASTER_3, gtin: '00000096385074' },
      ]);
      assert.equal(equivalentConflict.identifiers.length, 0);
      assert.equal(equivalentConflict.deduplication.cross_master_gtin_conflicts_dropped, 4);
      assert.equal(equivalentConflict.rejections.by_reason.cross_master_gtin_conflict, 4);

      // Same master claiming equivalent GTIN forms is NOT a cross-master conflict.
      const sameMasterPlan = planOriginBackfill([
        { master_product_id: MASTER_1, upc: '036000291452' },
        { master_product_id: MASTER_1, ean: '0036000291452' },
      ]);
      assert.equal(sameMasterPlan.identifiers.length, 2);
      assert.equal(sameMasterPlan.deduplication.cross_master_gtin_conflicts_dropped, 0);
      assert.equal(sameMasterPlan.rejections.by_reason.cross_master_gtin_conflict, 0);
    });

    it('skips GTIN rows already owned by another master_product_id in DB and within direct upsertIdentifiers chunks', async () => {
      const upsertedBatches: ProductIdentifierBackfillRow[][] = [];
      const existingDbIdentifiers = [
        {
          id: '10000000-0000-4000-8000-000000000001',
          master_product_id: MASTER_1,
          identifier_type: 'ean13',
          normalized_value: '8934588012112',
        },
        {
          id: '10000000-0000-4000-8000-000000000002',
          master_product_id: MASTER_1,
          identifier_type: 'upc_a',
          normalized_value: '036000291452',
        },
        {
          id: '10000000-0000-4000-8000-000000000003',
          master_product_id: MASTER_1,
          identifier_type: 'ean13',
          normalized_value: '3337875597388',
        },
      ];

      const mockRateClient = {
        from(table: string) {
          return {
            upsert(payload: unknown) {
              const rows = Array.isArray(payload)
                ? (payload as ProductIdentifierBackfillRow[])
                : [];
              upsertedBatches.push(rows);
              return {
                select() {
                  return Promise.resolve({
                    data: rows.map((_, idx) => ({ id: `id-${idx}` })),
                    error: null,
                  });
                },
              };
            },
            select() {
              let inNormalizedValues: string[] | null = null;
              let gtId: string | null = null;
              const builder = {
                in(col: string, vals: string[]) {
                  if (table === 'master_products') {
                    return Promise.resolve({
                      data: [MASTER_1, MASTER_2, MASTER_3]
                        .filter(id => vals.includes(id))
                        .map(id => ({ id })),
                      error: null,
                    });
                  }
                  if (table === 'items') {
                    return Promise.resolve({ data: [], error: null });
                  }
                  if (table === 'product_identifiers') {
                    if (col === 'normalized_value') {
                      inNormalizedValues = vals;
                    }
                    return builder;
                  }
                  return Promise.resolve({ data: [], error: null });
                },
                gt(_col: string, val: string) {
                  gtId = val;
                  return builder;
                },
                order() {
                  return builder;
                },
                limit(n: number) {
                  if (table === 'product_identifiers') {
                    const matched = existingDbIdentifiers.filter(row => {
                      if (
                        inNormalizedValues &&
                        !inNormalizedValues.includes(row.normalized_value)
                      ) {
                        return false;
                      }
                      if (gtId && row.id <= gtId) return false;
                      return true;
                    });
                    return Promise.resolve({
                      data: matched.slice(0, n),
                      error: null,
                    });
                  }
                  return Promise.resolve({ data: [], error: null });
                },
              };
              return builder;
            },
          };
        },
      };

      const repo = createSupabaseOriginBackfillRepository(
        mockRateClient as unknown as SupabaseClient
      );

      const makeRow = (
        masterId: string,
        type: ProductIdentifierBackfillRow['identifier_type'],
        value: string
      ): ProductIdentifierBackfillRow => ({
        master_product_id: masterId,
        item_id: null,
        identifier_type: type,
        identifier_value: value,
        normalized_value: value,
        market_code: type === 'market_code' ? value : null,
        gs1_prefix_country: null,
        country_of_origin: null,
        provenance: 'open_catalog',
        source_url: null,
        verified_at: null,
      });

      const res = await repo.upsertIdentifiers([
        // Conflict with existing DB row (MASTER_1 owns 8934588012112)
        makeRow(MASTER_2, 'ean13', '8934588012112'),
        // Equivalent zero-padded conflict with existing DB row (MASTER_1 owns upc_a 036000291452)
        makeRow(MASTER_2, 'ean13', '0036000291452'),
        // Same owner as existing DB row (MASTER_1 owns 3337875597388) -> allowed through to idempotent upsert
        makeRow(MASTER_1, 'ean13', '3337875597388'),
        // Non-GTIN market_code shared across masters -> allowed
        makeRow(MASTER_2, 'market_code', 'VN/A'),
        // Unclaimed GTIN on MASTER_3 -> allowed
        makeRow(MASTER_3, 'ean13', '4901777284302'),
      ]);

      assert.deepEqual(res, {
        attempted: 5,
        inserted: 3,
        skippedDuplicates: 0,
        skippedOrphaned: 0,
        skippedCrossMasterConflicts: 2,
      });
      assert.equal(upsertedBatches.length, 1);
      assert.deepEqual(
        upsertedBatches[0]!.map(
          r => `${r.master_product_id}:${r.identifier_type}:${r.normalized_value}`
        ),
        [
          `${MASTER_1}:ean13:3337875597388`,
          `${MASTER_2}:market_code:VN/A`,
          `${MASTER_3}:ean13:4901777284302`,
        ]
      );

      // Direct call with a within-chunk cross-master GTIN conflict must drop both and skip upsert.
      const directConflictRes = await repo.upsertIdentifiers([
        makeRow(MASTER_2, 'ean8', '89345887'),
        makeRow(MASTER_3, 'ean8', '89345887'),
      ]);
      assert.deepEqual(directConflictRes, {
        attempted: 2,
        inserted: 0,
        skippedDuplicates: 0,
        skippedOrphaned: 0,
        skippedCrossMasterConflicts: 2,
      });
      assert.equal(upsertedBatches.length, 1);

      // runOriginBackfill aggregates DB-side skippedCrossMasterConflicts into writes summary.
      const report = await runOriginBackfill(
        [
          {
            master_product_id: MASTER_2,
            ean: '8934588012112',
          },
        ],
        {
          apply: true,
          repository: repo,
        }
      );
      assert.equal(report.writes.identifier_rows_skipped_cross_master_conflicts, 1);
      assert.equal(report.writes.identifier_rows_inserted, 0);
    });

    it('aligns cert_number normalization and validation with PostgreSQL trim() (NBSP/tab handling)', async () => {
      assert.equal(
        normalizeCertNumberForBackfill('\u00A0 189456/22/cbmp-qld\t\u3000 '),
        '189456/22/CBMP-QLD'
      );
      assert.equal(normalizeCertNumberForBackfill('  5432/2021\u00A0\tđksp  '), '5432/2021 ĐKSP');

      // pgTrimUpperCertNumber strips ONLY ASCII spaces (U+0020), matching PostgreSQL trim().
      assert.equal(pgTrimUpperCertNumber('   189456/22/cbmp-qld   '), '189456/22/CBMP-QLD');
      assert.equal(pgTrimUpperCertNumber('\u00A0189456/22/cbmp-qld'), '\u00A0189456/22/CBMP-QLD');
      assert.equal(pgTrimUpperCertNumber('\t189456/22/cbmp-qld\t'), '\t189456/22/CBMP-QLD\t');

      const baseCert: ProductCertificationBackfillRow = {
        master_product_id: MASTER_1,
        item_id: null,
        cert_type: 'vn_cbmp',
        cert_number: '189456/22/CBMP-QLD',
        issuing_authority: 'Drug Administration of Vietnam (CBMP-QLD)',
        verification_status: 'format_valid',
        provenance: 'open_catalog',
      };
      assert.doesNotThrow(() => validateCertificationBackfillRow(baseCert));
      assert.throws(() =>
        validateCertificationBackfillRow({ ...baseCert, cert_number: ' 189456/22/CBMP-QLD ' })
      );
      assert.throws(() =>
        validateCertificationBackfillRow({ ...baseCert, cert_number: '\u00A0189456/22/CBMP-QLD' })
      );
      assert.throws(() =>
        validateCertificationBackfillRow({ ...baseCert, cert_number: '189456\u00A0/22/CBMP-QLD' })
      );
      assert.throws(() =>
        validateCertificationBackfillRow({ ...baseCert, cert_number: '189456/22/CBMP-QLD\t' })
      );

      // Listings with NBSP / tab around cert numbers normalize identically and dedup to 1 clean row.
      const certPlan = planOriginBackfill([
        {
          master_product_id: MASTER_1,
          description: 'Số CBMP:\u00A0189456/22/cbmp-qld\t',
        },
        {
          master_product_id: MASTER_1,
          description: 'Số CBMP: 189456/22/CBMP-QLD',
        },
      ]);
      assert.equal(certPlan.certifications.length, 1);
      assert.equal(certPlan.certifications[0]?.cert_number, '189456/22/CBMP-QLD');

      // Repository pre-check matches PostgreSQL upper(trim(cert_number)):
      // ASCII-padded existing row deduplicates, while NBSP-prefixed existing row has a distinct PG key.
      const insertedPayloads: ProductCertificationBackfillRow[][] = [];
      const certMockClient = {
        from(table: string) {
          return {
            insert(payload: unknown) {
              const rows = Array.isArray(payload)
                ? (payload as ProductCertificationBackfillRow[])
                : [];
              insertedPayloads.push(rows);
              return {
                select() {
                  return Promise.resolve({
                    data: rows.map((_, idx) => ({ id: `cert-${idx}` })),
                    error: null,
                  });
                },
              };
            },
            select() {
              const builder = {
                in(_col: string, vals: string[]) {
                  if (table === 'master_products') {
                    return Promise.resolve({
                      data: vals.map(id => ({ id })),
                      error: null,
                    });
                  }
                  return builder;
                },
                is() {
                  return builder;
                },
                gt() {
                  return builder;
                },
                order() {
                  return builder;
                },
                limit() {
                  if (table === 'product_certifications') {
                    return Promise.resolve({
                      data: [
                        {
                          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
                          master_product_id: MASTER_1,
                          item_id: null,
                          cert_type: 'vn_attp_dksp',
                          cert_number: '  5432/2021/đksp  ',
                        },
                        {
                          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
                          master_product_id: MASTER_2,
                          item_id: null,
                          cert_type: 'vn_cbmp',
                          cert_number: '\u00A0189456/22/CBMP-QLD',
                        },
                      ],
                      error: null,
                    });
                  }
                  return Promise.resolve({ data: [], error: null });
                },
              };
              return builder;
            },
          };
        },
      };

      const certRepo = createSupabaseOriginBackfillRepository(
        certMockClient as unknown as SupabaseClient
      );
      const certRes = await certRepo.upsertCertifications([
        {
          master_product_id: MASTER_1,
          item_id: null,
          cert_type: 'vn_attp_dksp',
          cert_number: '5432/2021/ĐKSP',
          issuing_authority: 'VFA (MOH Vietnam)',
          verification_status: 'format_valid',
          provenance: 'open_catalog',
        },
        {
          master_product_id: MASTER_2,
          item_id: null,
          cert_type: 'vn_cbmp',
          cert_number: '189456/22/CBMP-QLD',
          issuing_authority: 'Drug Administration of Vietnam (CBMP-QLD)',
          verification_status: 'format_valid',
          provenance: 'open_catalog',
        },
      ]);
      assert.equal(certRes.attempted, 2);
      assert.equal(certRes.skippedDuplicates, 1);
      assert.equal(certRes.inserted, 1);
      assert.equal(insertedPayloads.length, 1);
      assert.equal(insertedPayloads[0]?.[0]?.master_product_id, MASTER_2);
      assert.equal(insertedPayloads[0]?.[0]?.cert_number, '189456/22/CBMP-QLD');
    });

    it('trims ASCII spaces in linear time for long space-padded strings while preserving PostgreSQL trim() semantics (DOS/Rate#4383)', () => {
      // Edge cases: empty, all-spaces, internal spaces, and ASCII spaces wrapping non-ASCII whitespace.
      assert.equal(pgTrimUpperCertNumber(''), '');
      assert.equal(pgTrimUpperCertNumber('     '), '');
      assert.equal(pgTrimUpperCertNumber('  5432  /  2021  '), '5432  /  2021');
      assert.equal(
        pgTrimUpperCertNumber('   \u00A0189456/22/cbmp-qld\t   '),
        '\u00A0189456/22/CBMP-QLD\t'
      );
      assert.equal(
        pgTrimUpperCertNumber('  \u3000\uFEFF5432/2021/đksp\n  '),
        '\u3000\uFEFF5432/2021/ĐKSP\n'
      );

      assert.equal(normalizeCertNumberForBackfill(''), '');
      assert.equal(normalizeCertNumberForBackfill('   \u00A0\t\u3000\uFEFF  '), '');
      assert.equal(
        normalizeCertNumberForBackfill('   \u00A0189456/22/cbmp-qld\t   '),
        '189456/22/CBMP-QLD'
      );

      // Pathological polynomial-ReDoS inputs (long runs of ASCII spaces with non-space suffixes/prefixes)
      // must execute in linear O(n) time instead of quadratic backtracking.
      const pad = ' '.repeat(100_000);
      const paddedBoth = `${pad}189456/22/cbmp-qld${pad}`;
      const leadingOnly = `${pad}189456/22/cbmp-qld`;
      const trailingOnly = `189456/22/cbmp-qld${pad}`;
      const allSpaces = `${pad}${pad}`;
      const nonAsciiWrapped = `${pad}\u00A0189456/22/cbmp-qld\u3000${pad}`;

      const startMs = performance.now();
      assert.equal(pgTrimUpperCertNumber(paddedBoth), '189456/22/CBMP-QLD');
      assert.equal(pgTrimUpperCertNumber(leadingOnly), '189456/22/CBMP-QLD');
      assert.equal(pgTrimUpperCertNumber(trailingOnly), '189456/22/CBMP-QLD');
      assert.equal(pgTrimUpperCertNumber(allSpaces), '');
      assert.equal(pgTrimUpperCertNumber(nonAsciiWrapped), '\u00A0189456/22/CBMP-QLD\u3000');

      assert.equal(normalizeCertNumberForBackfill(paddedBoth), '189456/22/CBMP-QLD');
      assert.equal(normalizeCertNumberForBackfill(leadingOnly), '189456/22/CBMP-QLD');
      assert.equal(normalizeCertNumberForBackfill(trailingOnly), '189456/22/CBMP-QLD');
      assert.equal(normalizeCertNumberForBackfill(allSpaces), '');
      assert.equal(normalizeCertNumberForBackfill(nonAsciiWrapped), '189456/22/CBMP-QLD');
      const elapsedMs = performance.now() - startMs;

      assert.ok(
        elapsedMs < 1000,
        `Expected linear-time ASCII trimming on 100k+ padded strings (<1000ms), got ${elapsedMs.toFixed(1)}ms`
      );
    });
  });

  describe('Wave 58T Opus P2 hardening: resilient redacted partial_failure fallback & single-writer help (DOS/Rate#4385)', () => {
    it('falls back to a minimal pre-redacted count+cursor report when the final Zero-PII audit throws after --apply commits', async () => {
      const records: OriginBackfillListingRecord[] = [
        {
          master_product_id: MASTER_1,
          ean: '8934588012112',
          description: 'Số ĐKSP: 5432/2021/ĐKSP',
        },
      ];

      // Case 1: input_source triggers the final Zero-PII report audit after commits ->
      // first redacted fallback (`input_source: 'redacted'`) succeeds and preserves counts + cursors.
      const spy1 = createRecordingRepository();
      let err1: unknown = null;
      try {
        await runOriginBackfill(records, {
          apply: true,
          batchSize: 10,
          afterProductId: PROD_1,
          afterMasterId: MASTER_1,
          nextAfterProductId: PROD_2,
          nextAfterMasterId: MASTER_2,
          productsExhausted: true,
          mastersExhausted: true,
          inputSource: 'file:export-user@example.vn.json',
          repository: spy1.repository,
        });
      } catch (err) {
        err1 = err;
      }
      assert.ok(err1 instanceof OriginBackfillExecutionError);
      assert.equal(err1.partialReport.status, 'partial_failure');
      assert.equal(err1.partialReport.input_source, 'redacted');
      assert.equal(err1.partialReport.writes.identifier_chunks_executed, 1);
      assert.equal(err1.partialReport.writes.identifier_rows_inserted, 1);
      assert.equal(err1.partialReport.writes.certification_chunks_executed, 1);
      assert.equal(err1.partialReport.writes.certification_rows_inserted, 1);
      assert.deepEqual(err1.partialReport.cursors, {
        after_product_id: PROD_1,
        after_master_id: MASTER_1,
        next_after_product_id: PROD_1,
        next_after_master_id: MASTER_1,
        products_exhausted: false,
        masters_exhausted: false,
      });
      assert.equal(err1.partialReport.zero_pii_audit.passed, true);

      // Case 2: a probe collides with rejections/deduplication metadata so BOTH `buildReport('ok')`
      // AND `buildReport('partial_failure', ..., 'redacted')` throw -> falls back to minimal
      // pre-redacted count+cursor report dropping rejections/deduplication/planned_breakdown.
      const spy2 = createRecordingRepository();
      let err2: unknown = null;
      try {
        await runOriginBackfill(records, {
          apply: true,
          batchSize: 10,
          afterProductId: PROD_1,
          afterMasterId: MASTER_1,
          nextAfterProductId: PROD_2,
          nextAfterMasterId: MASTER_2,
          productsExhausted: true,
          mastersExhausted: true,
          inputSource: 'supabase:rate',
          forbiddenPiiProbes: ['duplicate_identifiers_merged'],
          repository: spy2.repository,
        });
      } catch (err) {
        err2 = err;
      }
      assert.ok(err2 instanceof OriginBackfillExecutionError);
      assert.equal(err2.partialReport.status, 'partial_failure');
      assert.equal(err2.partialReport.input_source, 'redacted');
      assert.equal('redacted_fallback' in err2.partialReport, true);
      assert.equal('deduplication' in err2.partialReport, false);
      assert.equal('rejections' in err2.partialReport, false);
      assert.equal('planned_breakdown' in err2.partialReport, false);
      assert.equal(err2.partialReport.writes.identifier_chunks_executed, 1);
      assert.equal(err2.partialReport.writes.identifier_rows_inserted, 1);
      assert.equal(err2.partialReport.writes.certification_chunks_executed, 1);
      assert.equal(err2.partialReport.writes.certification_rows_inserted, 1);
      assert.deepEqual(err2.partialReport.cursors, {
        after_product_id: PROD_1,
        after_master_id: MASTER_1,
        next_after_product_id: PROD_1,
        next_after_master_id: MASTER_1,
        products_exhausted: false,
        masters_exhausted: false,
      });
      assert.equal(err2.partialReport.zero_pii_audit.passed, true);

      // Case 3: extreme probe colliding even with minimal report keys STILL throws
      // OriginBackfillExecutionError preserving committed counts and resume cursors.
      const spy3 = createRecordingRepository();
      let err3: unknown = null;
      try {
        await runOriginBackfill(records, {
          apply: true,
          batchSize: 10,
          afterProductId: PROD_1,
          afterMasterId: MASTER_1,
          nextAfterProductId: PROD_2,
          nextAfterMasterId: MASTER_2,
          productsExhausted: false,
          mastersExhausted: false,
          inputSource: 'supabase:rate',
          forbiddenPiiProbes: ['partial_failure', 'duplicate_identifiers_merged'],
          repository: spy3.repository,
        });
      } catch (err) {
        err3 = err;
      }
      assert.ok(err3 instanceof OriginBackfillExecutionError);
      assert.equal(err3.partialReport.status, 'partial_failure');
      assert.equal('redacted_fallback' in err3.partialReport, true);
      assert.equal('deduplication' in err3.partialReport, false);
      assert.equal('rejections' in err3.partialReport, false);
      assert.equal(err3.partialReport.writes.identifier_rows_inserted, 1);
      assert.equal(err3.partialReport.writes.certification_rows_inserted, 1);
      assert.equal(err3.partialReport.cursors.after_product_id, PROD_1);
      assert.equal(err3.partialReport.cursors.next_after_product_id, PROD_1);
      assert.equal(err3.partialReport.zero_pii_audit.passed, false);
    });

    it('documents single-writer --apply requirement clearly in CLI --help text', async () => {
      let helpOut = '';
      const res = await runOriginBackfillCli(['--help'], {
        writeStdout: chunk => {
          helpOut += chunk;
        },
      });
      assert.equal(res, null);
      assert.match(helpOut, /single-writer/i);
      assert.match(helpOut, /one --apply writer at a time/i);
    });
  });

  describe('Wave 58X master-level origin consensus across sibling listings (DOS/Rate#4402)', () => {
    it('resolves identifier origin from sibling listings and master custom_fields.origin_country permutation-invariantly', () => {
      const mpnOnlyListing: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        source_priority: 1,
        source_url: 'https://shop-a.example.vn/p1',
        attributes: [{ name: 'Model', value: 'AC0650/10' }],
      };
      const originOnlySibling: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        source_priority: 1,
        source_url: 'https://shop-b.example.vn/p1',
        attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
      };

      const forward = planOriginBackfill([mpnOnlyListing, originOnlySibling]);
      const reverse = planOriginBackfill([originOnlySibling, mpnOnlyListing]);

      assert.deepEqual(forward.identifiers, reverse.identifiers);
      assert.equal(forward.identifiers.length, 1);
      assert.equal(forward.identifiers[0]?.normalized_value, 'AC0650/10');
      assert.equal(forward.identifiers[0]?.country_of_origin, 'CN');
      assert.equal(forward.deduplication.master_origin_consensus_resolved, 1);
      assert.equal(forward.deduplication.origin_conflicts_nulled, 0);
      assert.equal(forward.master_origin_consensus.masters_resolved, 1);
      assert.equal(forward.master_origin_consensus.masters_conflicted, 0);
      assert.equal(forward.master_origin_consensus.planned_identifiers_with_origin, 1);
    });

    it('lets explicit higher-priority master custom_fields.origin_country resolve over noisy lower-priority listings', () => {
      const masterRecord: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        source_priority: 2,
        specifications: {
          custom_fields: {
            origin_country: 'Switzerland',
          },
        },
      };
      const listingCn: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        source_priority: 1,
        source_url: 'https://shop-a.example.vn/p',
        attributes: [
          { name: 'Mã sản phẩm', value: 'MDHA4SA/A' },
          { name: 'Xuất xứ', value: 'Trung Quốc' },
        ],
      };
      const listingVn: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        source_priority: 1,
        source_url: 'https://shop-b.example.vn/p',
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
      };

      const baseline = planOriginBackfill([masterRecord, listingCn, listingVn]);
      assert.equal(baseline.identifiers.length, 2); // brand_mpn + market_code SA/A
      for (const row of baseline.identifiers) {
        assert.equal(row.country_of_origin, 'CH');
      }
      assert.equal(baseline.deduplication.origin_conflicts_nulled, 0);
      assert.equal(baseline.master_origin_consensus.masters_resolved, 1);
      assert.equal(baseline.master_origin_consensus.masters_conflicted, 0);

      for (const perm of permutations3([masterRecord, listingCn, listingVn])) {
        const res = planOriginBackfill(perm);
        assert.deepEqual(res.identifiers, baseline.identifiers);
        assert.equal(res.deduplication.origin_conflicts_nulled, 0);
      }
    });

    it('keeps equal-priority multi-country sibling conflicts strictly fail-closed across all permutations', () => {
      const listingMpn: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        source_priority: 1,
        source_url: 'https://shop-a.example.vn/p',
        attributes: [{ name: 'Model', value: 'VA1650' }],
      };
      const siblingCn: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        source_priority: 1,
        source_url: 'https://shop-b.example.vn/p',
        attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
      };
      const siblingVn: OriginBackfillListingRecord = {
        master_product_id: MASTER_1,
        source_priority: 1,
        source_url: 'https://shop-c.example.vn/p',
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
      };

      const baseline = planOriginBackfill([listingMpn, siblingCn, siblingVn]);
      assert.equal(baseline.identifiers.length, 1);
      assert.equal(baseline.identifiers[0]?.country_of_origin, null);
      assert.equal(baseline.deduplication.origin_conflicts_nulled, 1);
      assert.equal(baseline.master_origin_consensus.masters_resolved, 0);
      assert.equal(baseline.master_origin_consensus.masters_conflicted, 1);

      for (const perm of permutations3([listingMpn, siblingCn, siblingVn])) {
        const res = planOriginBackfill(perm);
        assert.deepEqual(res.identifiers, baseline.identifiers);
        assert.equal(res.deduplication.origin_conflicts_nulled, 1);
      }
    });

    it('hydrates complete sibling clusters across --limit splits and keeps master priority 2 separate from product rows', async () => {
      const PROD_3 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      const allProducts = [
        {
          id: PROD_1,
          cluster_id: MASTER_1,
          item_id: ITEM_1,
          title: 'Conflicting cluster sibling CN',
          description: null,
          attributes: [
            { name: 'Mã sản phẩm', value: 'VA1650' },
            { name: 'Xuất xứ', value: 'Trung Quốc' },
          ],
          url: 'https://shop-a.example.vn/p1',
        },
        {
          id: PROD_2,
          cluster_id: MASTER_2,
          item_id: null,
          title: 'Master priority override listing',
          description: null,
          attributes: [
            { name: 'Mã sản phẩm', value: 'MDHA4SA/A' },
            { name: 'Xuất xứ', value: 'Trung Quốc' },
          ],
          url: 'https://shop-b.example.vn/p2',
        },
        {
          id: PROD_3,
          cluster_id: MASTER_1,
          item_id: ITEM_1,
          title: 'Conflicting cluster sibling VN',
          description: null,
          attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
          url: 'https://shop-c.example.vn/p3',
        },
      ];
      const allMasters = [
        {
          id: MASTER_1,
          item_id: ITEM_1,
          name: 'Master 1 Conflict Cluster',
          description: null,
          specifications: {},
        },
        {
          id: MASTER_2,
          item_id: null,
          name: 'Master 2 Swiss Override',
          description: null,
          specifications: {
            custom_fields: {
              origin_country: 'Switzerland',
            },
          },
        },
      ];

      const mockRateClient = {
        from(table: string) {
          return {
            select() {
              const state: { inIds?: string[]; gtId?: string } = {};
              const builder = {
                eq() {
                  return builder;
                },
                not() {
                  return builder;
                },
                gt(_col: string, val: string) {
                  state.gtId = val;
                  return builder;
                },
                in(_col: string, vals: string[]) {
                  state.inIds = vals;
                  if (table === 'master_products') {
                    return Promise.resolve({
                      data: allMasters.filter(m => vals.includes(m.id)),
                      error: null,
                    });
                  }
                  return builder;
                },
                order() {
                  return builder;
                },
                limit(n: number) {
                  if (table === 'products') {
                    const scoped = state.inIds
                      ? allProducts.filter(p => state.inIds!.includes(p.cluster_id))
                      : allProducts;
                    const filtered = state.gtId ? scoped.filter(p => p.id > state.gtId!) : scoped;
                    return Promise.resolve({ data: filtered.slice(0, n), error: null });
                  }
                  if (table === 'master_products') {
                    const filtered = state.gtId
                      ? allMasters.filter(m => m.id > state.gtId!)
                      : allMasters;
                    return Promise.resolve({ data: filtered.slice(0, n), error: null });
                  }
                  return Promise.resolve({ data: [], error: null });
                },
              };
              return builder;
            },
          };
        },
      };

      const repo = createSupabaseOriginBackfillRepository({
        schema: () => mockRateClient,
      } as unknown as SupabaseClient);

      // Run 1 (--limit 1): primary scan sees ONLY PROD_1 (CN), but sibling hydration pulls PROD_3 (VN)
      // plus MASTER_1 (priority 2) so the equal-tier conflict fails closed immediately.
      const run1Fetch = await repo.fetchListingRecords!({ limit: 1 });
      assert.equal(run1Fetch.nextAfterProductId, PROD_1);
      assert.equal(run1Fetch.productsExhausted, false);
      const run1Plan = planOriginBackfill(run1Fetch.records);
      assert.equal(run1Plan.identifiers.length, 1);
      assert.equal(run1Plan.identifiers[0]?.normalized_value, 'VA1650');
      assert.equal(run1Plan.identifiers[0]?.country_of_origin, null);
      assert.equal(run1Plan.deduplication.origin_conflicts_nulled, 1);

      // Run 2 (--limit 1 --after-product-id PROD_1): sees PROD_2 (CN) + MASTER_2 (priority 2, CH).
      // Because master.specifications is NOT embedded on PROD_2, there is ZERO intra-record
      // ambiguous_origin rejection, and priority-2 master CH cleanly wins over listing CN.
      const run2Fetch = await repo.fetchListingRecords!({
        limit: 1,
        afterProductId: run1Fetch.nextAfterProductId,
      });
      assert.equal(run2Fetch.nextAfterProductId, PROD_2);
      const run2ProductRec = run2Fetch.records.find(r => r.source_priority === 1);
      const run2MasterRec = run2Fetch.records.find(r => r.source_priority === 2);
      assert.equal(run2ProductRec?.specifications, null);
      assert.ok(run2MasterRec?.specifications);
      const run2Plan = planOriginBackfill(run2Fetch.records);
      assert.equal(run2Plan.rejections.by_reason.ambiguous_origin ?? 0, 0);
      assert.equal(run2Plan.identifiers.length, 2); // MDHA4SA/A + SA/A
      for (const row of run2Plan.identifiers) {
        assert.equal(row.country_of_origin, 'CH');
      }

      // Run 3 (--limit 1 --after-product-id PROD_2): primary scan sees ONLY PROD_3 (VN),
      // hydrates PROD_1 (CN) + MASTER_1, and plans the exact same fail-closed result as Run 1.
      const run3Fetch = await repo.fetchListingRecords!({
        limit: 1,
        afterProductId: run2Fetch.nextAfterProductId,
      });
      assert.equal(run3Fetch.nextAfterProductId, PROD_3);
      const run3Plan = planOriginBackfill(run3Fetch.records);
      assert.deepEqual(run3Plan.identifiers, run1Plan.identifiers);
      assert.equal(run3Plan.deduplication.origin_conflicts_nulled, 1);

      // CLI --from-db --limit 1 must NOT slice away hydrated siblings/master before planning!
      let cliStdout = '';
      await runOriginBackfillCli(['--from-db', '--limit', '1'], {
        createRepository: async () => repo,
        writeStdout: chunk => {
          cliStdout += chunk;
        },
      });
      const cliReport = JSON.parse(cliStdout) as OriginBackfillReport;
      assert.equal(cliReport.limit, 1);
      assert.equal(cliReport.input_summary.records_processed, 3);
      assert.equal(cliReport.deduplication.origin_conflicts_nulled, 1);
      assert.equal(cliReport.master_origin_consensus.masters_conflicted, 1);
      assert.equal(cliReport.deduplication.planned_origin_profile_rows, 1);
      assert.equal(cliReport.planned_breakdown.origin_profiles_by_status.conflicted, 1);
    });
  });

  describe('Standalone rate.product_origin_profiles backfill writer (Option A2, DOS/Rate#4418)', () => {
    it('validates product_origin_profiles rows strictly against all SQL CHECK and trigger invariants', () => {
      const validResolved: ProductOriginProfileBackfillRow = {
        master_product_id: MASTER_1,
        country_of_origin: 'JP',
        origin_status: 'resolved',
        conflicting_countries: null,
        provenance: DB_EXTRACTED_PROVENANCE,
        source_url: 'https://rate.vn/products/meiji-step-800g',
        source_listing_count: 3,
        verified_at: null,
      };
      const validConflicted: ProductOriginProfileBackfillRow = {
        master_product_id: MASTER_2,
        country_of_origin: null,
        origin_status: 'conflicted',
        conflicting_countries: ['CN', 'VN'],
        provenance: DB_EXTRACTED_PROVENANCE,
        source_url: null,
        source_listing_count: 2,
        verified_at: null,
      };
      const validUnknown: ProductOriginProfileBackfillRow = {
        master_product_id: MASTER_3,
        country_of_origin: null,
        origin_status: 'unknown',
        conflicting_countries: null,
        provenance: DB_EXTRACTED_PROVENANCE,
        source_url: null,
        source_listing_count: 0,
        verified_at: null,
      };

      assert.doesNotThrow(() => validateOriginProfileBackfillRow(validResolved));
      assert.doesNotThrow(() => validateOriginProfileBackfillRow(validConflicted));
      assert.doesNotThrow(() => validateOriginProfileBackfillRow(validUnknown));

      // Invalid UUID
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validResolved, master_product_id: 'bad-uuid' })
      );
      // Disallowed origin_status
      assert.throws(() =>
        validateOriginProfileBackfillRow({
          ...validResolved,
          origin_status: 'pending' as ProductOriginProfileBackfillRow['origin_status'],
        })
      );
      // Resolved requires uppercase ISO-2 country_of_origin and null conflicting_countries
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validResolved, country_of_origin: null })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validResolved, country_of_origin: 'jp' })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validResolved, country_of_origin: 'JPN' })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validResolved, conflicting_countries: ['CN', 'JP'] })
      );
      // Conflicted requires null country_of_origin and sorted unique ISO-2 array len >= 2
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validConflicted, country_of_origin: 'CN' })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validConflicted, conflicting_countries: null })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validConflicted, conflicting_countries: ['CN'] })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({
          ...validConflicted,
          conflicting_countries: ['VN', 'CN'],
        })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({
          ...validConflicted,
          conflicting_countries: ['CN', 'CN'],
        })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({
          ...validConflicted,
          conflicting_countries: ['cn', 'VN'],
        })
      );
      // Unknown requires both country_of_origin and conflicting_countries to be null
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validUnknown, country_of_origin: 'VN' })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validUnknown, conflicting_countries: ['CN', 'VN'] })
      );
      // Provenance, source_listing_count, verified_at, source_url guards
      assert.throws(() =>
        validateOriginProfileBackfillRow({
          ...validResolved,
          provenance: 'brand_official' as ProductOriginProfileBackfillRow['provenance'],
        })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validResolved, source_listing_count: -1 })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validResolved, source_listing_count: -0 })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validResolved, source_listing_count: 1.5 })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({ ...validResolved, source_listing_count: 2_147_483_648 })
      );
      validateOriginProfileBackfillRow({ ...validResolved, source_listing_count: 2_147_483_647 });
      assert.throws(() =>
        validateOriginProfileBackfillRow({
          ...validResolved,
          verified_at: '2026-12-19T00:00:00Z' as unknown as null,
        })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({
          ...validResolved,
          source_url: 'https://user:secret@rate.vn/p/1',
        })
      );
      assert.throws(() =>
        validateOriginProfileBackfillRow({
          ...validResolved,
          source_url: 'https://shop.example.vn/?contact=owner@example.vn',
        })
      );
    });

    it('plans standalone FMCG resolved profiles, permutation-invariant multi-country conflicts, and skips missing masters', () => {
      const fmcgResolvedRecord: OriginBackfillListingRecord = {
        id: 'fmcg-standalone-1',
        master_product_id: MASTER_1,
        name: 'Sữa bột Meiji Step 800g',
        specifications: {
          custom_fields: {
            origin_country: 'Nhật Bản',
          },
        },
        source_priority: 2,
      };
      const fmcgCorroboratingListing: OriginBackfillListingRecord = {
        id: 'fmcg-listing-1',
        master_product_id: MASTER_1,
        title: 'Sữa Meiji Step 800g nội địa Nhật',
        attributes: [{ name: 'Xuất xứ', value: 'Japan' }],
        source_url: 'https://concung.com/sua-meiji-step-800g',
        source_priority: 1,
      };
      const fmcgDisagreeingLowerListing: OriginBackfillListingRecord = {
        id: 'fmcg-listing-2-disagree',
        master_product_id: MASTER_1,
        title: 'Sữa Meiji Step 800g',
        attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
        source_url: 'https://wrong-origin.example.vn/should-not-attach',
        source_priority: 1,
      };

      const conflictA: OriginBackfillListingRecord = {
        id: 'conflict-a',
        master_product_id: MASTER_2,
        title: 'Bỉm Merries Size M',
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
        source_url: 'https://z-shop.example.vn/merries',
        source_priority: 1,
      };
      const conflictB: OriginBackfillListingRecord = {
        id: 'conflict-b',
        master_product_id: MASTER_2,
        title: 'Bỉm Merries Size M',
        attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
        source_url: 'https://a-shop.example.vn/merries',
        source_priority: 1,
      };
      const conflictC: OriginBackfillListingRecord = {
        id: 'conflict-c',
        master_product_id: MASTER_2,
        title: 'Bỉm Merries Size M',
        attributes: [{ name: 'Xuất xứ', value: 'Nhật Bản' }],
        source_url: 'https://m-shop.example.vn/merries',
        source_priority: 1,
      };
      const missingOriginMaster: OriginBackfillListingRecord = {
        id: 'missing-origin-master',
        master_product_id: MASTER_3,
        title: 'Dịch vụ khám tổng quát (no physical origin)',
        source_priority: 2,
      };

      const basePlan = planOriginBackfill([
        fmcgResolvedRecord,
        fmcgCorroboratingListing,
        fmcgDisagreeingLowerListing,
        conflictA,
        conflictB,
        conflictC,
        missingOriginMaster,
      ]);

      // Zero identifiers/certifications on standalone FMCG masters, yet origin_profiles are planned!
      assert.equal(basePlan.identifiers.length, 0);
      assert.equal(basePlan.certifications.length, 0);
      assert.equal(basePlan.input_summary.skipped_no_extractable_signals, 1);
      assert.equal(basePlan.input_summary.listings_with_origin, 6);
      assert.equal(basePlan.deduplication.planned_origin_profile_rows, 2);
      assert.equal(basePlan.planned_breakdown.origin_profiles_by_status.resolved, 1);
      assert.equal(basePlan.planned_breakdown.origin_profiles_by_status.conflicted, 1);
      assert.equal(basePlan.planned_breakdown.origin_profiles_by_status.unknown, 0);

      const resolvedProfile = basePlan.origin_profiles.find(p => p.master_product_id === MASTER_1);
      assert.deepEqual(resolvedProfile, {
        master_product_id: MASTER_1,
        country_of_origin: 'JP',
        origin_status: 'resolved',
        conflicting_countries: null,
        provenance: DB_EXTRACTED_PROVENANCE,
        source_url: 'https://concung.com/sua-meiji-step-800g',
        source_listing_count: 1, // only corroborating JP listing (excludes priority-2 master spec and CN listing)
        verified_at: null,
      });

      const conflictedProfile = basePlan.origin_profiles.find(
        p => p.master_product_id === MASTER_2
      );
      assert.deepEqual(conflictedProfile, {
        master_product_id: MASTER_2,
        country_of_origin: null,
        origin_status: 'conflicted',
        conflicting_countries: ['CN', 'JP', 'VN'],
        provenance: DB_EXTRACTED_PROVENANCE,
        source_url: 'https://a-shop.example.vn/merries',
        source_listing_count: 3,
        verified_at: null,
      });

      assert.equal(
        basePlan.origin_profiles.find(p => p.master_product_id === MASTER_3),
        undefined
      );

      // Permutation invariance across all 6 orderings of the 3 conflicting listings
      for (const perm of permutations3([conflictA, conflictB, conflictC])) {
        const permPlan = planOriginBackfill([...perm]);
        assert.deepEqual(permPlan.origin_profiles, [conflictedProfile]);
      }
    });

    it('persists origin_profiles idempotently via --apply and reports partial failure cleanly', async () => {
      const records: OriginBackfillListingRecord[] = [
        {
          id: 'fmcg-1',
          master_product_id: MASTER_1,
          title: 'Sữa Meiji 800g',
          attributes: [{ name: 'Xuất xứ', value: 'Nhật Bản' }],
          source_url: 'https://concung.com/meiji',
        },
        {
          id: 'conflict-1',
          master_product_id: MASTER_2,
          title: 'Máy lọc không khí',
          attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
        },
        {
          id: 'conflict-2',
          master_product_id: MASTER_2,
          title: 'Máy lọc không khí',
          attributes: [{ name: 'Xuất xứ', value: 'Thái Lan' }],
        },
      ];

      // Dry-run performs zero origin_profiles writes
      const drySpy = createRecordingRepository();
      const dryReport = await runOriginBackfill(records, { repository: drySpy.repository });
      assert.equal(drySpy.originProfileChunks.length, 0);
      assert.equal(dryReport.deduplication.planned_origin_profile_rows, 2);
      assert.equal(dryReport.writes.origin_profile_chunks_executed, 0);
      assert.equal(dryReport.writes.origin_profile_rows_attempted, 0);

      // Apply with batchSize=1 writes 2 chunks and counts duplicates cleanly on idempotent re-run
      const applySpy = createRecordingRepository({ originProfileDuplicateCount: 1 });
      const applyReport = await runOriginBackfill(records, {
        apply: true,
        batchSize: 1,
        repository: applySpy.repository,
      });
      assert.equal(applySpy.originProfileChunks.length, 2);
      assert.equal(applyReport.writes.origin_profile_chunks_executed, 2);
      assert.equal(applyReport.writes.origin_profile_rows_attempted, 2);
      assert.equal(applyReport.writes.origin_profile_rows_inserted, 0);
      assert.equal(applyReport.writes.origin_profile_rows_skipped_duplicates, 2);
      assert.equal(applyReport.zero_pii_audit.passed, true);

      // Partial failure on chunk 1 preserves chunk 0 committed count and non-advancing cursors
      const failSpy = createRecordingRepository({
        failOnOriginProfileChunkIndex: 1,
        failureMessage: 'simulated origin profile write timeout',
      });
      await assert.rejects(
        () =>
          runOriginBackfill(records, {
            apply: true,
            batchSize: 1,
            afterProductId: PROD_1,
            nextAfterProductId: PROD_2,
            productsExhausted: true,
            repository: failSpy.repository,
          }),
        (err: unknown) => {
          assert.ok(err instanceof OriginBackfillExecutionError);
          assert.equal(err.partialReport.status, 'partial_failure');
          assert.equal(err.partialReport.failure?.table, 'product_origin_profiles');
          assert.equal(err.partialReport.failure?.chunk_index, 1);
          assert.equal(err.partialReport.writes.origin_profile_chunks_executed, 1);
          assert.equal(err.partialReport.writes.origin_profile_rows_inserted, 1);
          assert.equal(err.partialReport.cursors.next_after_product_id, PROD_1);
          assert.equal(err.partialReport.cursors.products_exhausted, false);
          assert.equal(err.partialReport.zero_pii_audit.passed, true);
          return true;
        }
      );
    });

    it('upserts product_origin_profiles with ignoreDuplicates=true, filters orphans, and surfaces clear PGRST205/42P01 diagnostics', async () => {
      assert.equal(PRODUCT_ORIGIN_PROFILES_CONFLICT_TARGET, 'master_product_id');

      const existingProfiles = new Map<string, ProductOriginProfileBackfillRow>([
        [
          MASTER_1,
          {
            master_product_id: MASTER_1,
            country_of_origin: 'JP',
            origin_status: 'resolved',
            conflicting_countries: null,
            provenance: 'brand_official' as unknown as typeof DB_EXTRACTED_PROVENANCE,
            source_url: 'https://meiji.co.jp/official',
            source_listing_count: 1,
            verified_at: null,
          },
        ],
      ]);
      const upsertCalls: Array<{
        rows: readonly ProductOriginProfileBackfillRow[];
        options: { onConflict: string; ignoreDuplicates: boolean };
      }> = [];
      let simulatedError: { code: string; message: string } | null = null;

      const mockRateClient = {
        from(table: string) {
          if (table === 'master_products') {
            return {
              select() {
                return {
                  in(_col: string, vals: string[]) {
                    const valid = vals.filter(id => id === MASTER_1 || id === MASTER_2);
                    return Promise.resolve({ data: valid.map(id => ({ id })), error: null });
                  },
                };
              },
            };
          }
          if (table === 'product_origin_profiles') {
            return {
              upsert(
                rows: readonly ProductOriginProfileBackfillRow[],
                options: { onConflict: string; ignoreDuplicates: boolean }
              ) {
                upsertCalls.push({ rows, options });
                return {
                  select() {
                    if (simulatedError) {
                      return Promise.resolve({ data: null, error: simulatedError });
                    }
                    const inserted: Array<{ master_product_id: string }> = [];
                    for (const row of rows) {
                      if (!existingProfiles.has(row.master_product_id)) {
                        existingProfiles.set(row.master_product_id, row);
                        inserted.push({ master_product_id: row.master_product_id });
                      }
                    }
                    return Promise.resolve({ data: inserted, error: null });
                  },
                };
              },
            };
          }
          throw new Error(`Unexpected table: ${table}`);
        },
      };

      const repo = createSupabaseOriginBackfillRepository({
        schema: () => mockRateClient,
      } as unknown as SupabaseClient);

      const batch: ProductOriginProfileBackfillRow[] = [
        {
          master_product_id: MASTER_1,
          country_of_origin: 'CN',
          origin_status: 'resolved',
          conflicting_countries: null,
          provenance: DB_EXTRACTED_PROVENANCE,
          source_url: 'https://crawler.example.vn/item-1',
          source_listing_count: 2,
          verified_at: null,
        },
        {
          master_product_id: MASTER_2,
          country_of_origin: null,
          origin_status: 'conflicted',
          conflicting_countries: ['DE', 'NZ'],
          provenance: DB_EXTRACTED_PROVENANCE,
          source_url: null,
          source_listing_count: 2,
          verified_at: null,
        },
        {
          master_product_id: MASTER_ORPHAN,
          country_of_origin: 'VN',
          origin_status: 'resolved',
          conflicting_countries: null,
          provenance: DB_EXTRACTED_PROVENANCE,
          source_url: null,
          source_listing_count: 1,
          verified_at: null,
        },
      ];

      const res = await repo.upsertOriginProfiles(batch);
      assert.deepEqual(res, {
        attempted: 3,
        inserted: 1,
        skippedDuplicates: 1,
        skippedOrphaned: 1,
      });
      assert.equal(upsertCalls.length, 1);
      assert.deepEqual(upsertCalls[0]?.options, {
        onConflict: 'master_product_id',
        ignoreDuplicates: true,
      });
      // Existing brand_official record for MASTER_1 must NEVER be downgraded
      assert.equal(existingProfiles.get(MASTER_1)?.country_of_origin, 'JP');
      assert.equal(existingProfiles.get(MASTER_1)?.provenance as string, 'brand_official');
      assert.deepEqual(existingProfiles.get(MASTER_2)?.conflicting_countries, ['DE', 'NZ']);

      // Re-running is 100% idempotent (0 new inserts, 2 duplicates skipped)
      const secondRes = await repo.upsertOriginProfiles(batch.slice(0, 2));
      assert.deepEqual(secondRes, {
        attempted: 2,
        inserted: 0,
        skippedDuplicates: 2,
        skippedOrphaned: 0,
      });

      // PGRST205 (schema cache miss before DOS/DOS.Me#3059 deploy) produces a clear, Zero-PII diagnostic
      simulatedError = {
        code: 'PGRST205',
        message: "Could not find the table 'rate.product_origin_profiles' in the schema cache",
      };
      await assert.rejects(
        () => repo.upsertOriginProfiles(batch.slice(0, 1)),
        /rate\.product_origin_profiles is unavailable \(PGRST205\): deploy migration DOS\/DOS\.Me#3059/
      );

      // 42P01 (PostgreSQL undefined table) produces a clear, Zero-PII diagnostic
      simulatedError = {
        code: '42P01',
        message: 'relation "rate.product_origin_profiles" does not exist',
      };
      await assert.rejects(
        () => repo.upsertOriginProfiles(batch.slice(0, 1)),
        /rate\.product_origin_profiles is unavailable \(42P01\): deploy migration DOS\/DOS\.Me#3059/
      );

      // End-to-end via runOriginBackfill: PGRST205 message survives Zero-PII audit without digit redaction
      simulatedError = {
        code: 'PGRST205',
        message: "Could not find the table 'rate.product_origin_profiles' in the schema cache",
      };
      await assert.rejects(
        () =>
          runOriginBackfill(
            [
              {
                id: 'fmcg-pre-deploy',
                master_product_id: MASTER_1,
                title: 'Sữa Meiji 800g',
                attributes: [{ name: 'Xuất xứ', value: 'Nhật Bản' }],
              },
            ],
            { apply: true, repository: repo }
          ),
        (err: unknown) => {
          assert.ok(err instanceof OriginBackfillExecutionError);
          assert.equal(err.partialReport.failure?.table, 'product_origin_profiles');
          assert.match(
            err.partialReport.failure?.message ?? '',
            /rate\.product_origin_profiles is unavailable \(PGRST205\): deploy migration DOS\/DOS\.Me#3059/
          );
          assert.equal(err.partialReport.zero_pii_audit.passed, true);
          return true;
        }
      );
    });

    it('enforces Zero-PII payload audit across planned origin_profiles rows', () => {
      const piiProbe = '0912345678';
      assert.throws(
        () =>
          assertZeroPiiBackfillPayload(
            [],
            [],
            [piiProbe],
            [
              {
                master_product_id: MASTER_1,
                country_of_origin: 'VN',
                origin_status: 'resolved',
                conflicting_countries: null,
                provenance: DB_EXTRACTED_PROVENANCE,
                source_url: `https://shop.example.vn/item/${piiProbe}`,
                source_listing_count: 1,
                verified_at: null,
              },
            ]
          ),
        /Zero-PII audit failed/
      );
    });

    it('excludes non-physical masters (service/place/organization) from origin consensus, identifiers, and origin_profiles permutation-invariantly', () => {
      const MASTER_SVC = '55555555-5555-4555-8555-555555555551';
      const MASTER_PLACE = '55555555-5555-4555-8555-555555555552';
      const MASTER_ORG = '55555555-5555-4555-8555-555555555553';
      const records: readonly OriginBackfillListingRecord[] = [
        {
          id: 'phys-explicit',
          master_product_id: MASTER_1,
          entity_type: 'product',
          title: 'Dầu ăn Neptune 1L',
          attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
        },
        {
          id: 'phys-null',
          master_product_id: MASTER_2,
          entity_type: null,
          title: 'Sữa Meiji 800g',
          attributes: [{ name: 'Xuất xứ', value: 'Nhật Bản' }],
        },
        // Sibling with omitted entity_type paired with sibling declaring entity_type='service'
        {
          id: 'svc-listing-omitted-entity',
          master_product_id: MASTER_SVC,
          title: 'Thẻ tín dụng Visa Platinum',
          attributes: [
            { name: 'Xuất xứ', value: 'Hoa Kỳ' },
            { name: 'Model', value: 'VISA-PLAT-2026' },
          ],
        },
        {
          id: 'svc-master-explicit-entity',
          master_product_id: MASTER_SVC,
          entity_type: 'service',
          title: 'Thẻ tín dụng Visa Platinum',
          attributes: [{ name: 'Xuất xứ', value: 'Hoa Kỳ' }],
        },
        // Conflicted non-physical place master must NOT pollute conflicted counts
        {
          id: 'place-1',
          master_product_id: MASTER_PLACE,
          entity_type: 'place',
          title: 'Nha khoa Quốc tế',
          attributes: [{ name: 'Xuất xứ', value: 'Đức' }],
        },
        {
          id: 'place-2',
          master_product_id: MASTER_PLACE,
          entity_type: 'place',
          title: 'Nha khoa Quốc tế',
          attributes: [{ name: 'Xuất xứ', value: 'Nhật Bản' }],
        },
        {
          id: 'org-1',
          master_product_id: MASTER_ORG,
          entity_type: 'organization',
          title: 'Trung tâm Anh ngữ ABC',
          attributes: [{ name: 'Xuất xứ', value: 'Anh' }],
        },
      ];

      const forward = planOriginBackfill(records);
      const reversed = planOriginBackfill([...records].reverse());

      for (const plan of [forward, reversed]) {
        assert.deepEqual(
          plan.origin_profiles.map(p => ({
            id: p.master_product_id,
            country: p.country_of_origin,
          })),
          [
            { id: MASTER_1, country: 'VN' },
            { id: MASTER_2, country: 'JP' },
          ]
        );
        // Consensus counters stay strictly aligned with physical origin_profiles
        assert.equal(plan.master_origin_consensus.masters_evaluated, 2);
        assert.equal(plan.master_origin_consensus.masters_resolved, 2);
        assert.equal(plan.master_origin_consensus.masters_conflicted, 0);
        assert.equal(plan.master_origin_consensus.masters_missing, 0);
        assert.deepEqual(plan.master_origin_consensus.by_country, { JP: 1, VN: 1 });
        assert.equal(
          plan.master_origin_consensus.masters_resolved,
          plan.planned_breakdown.origin_profiles_by_status.resolved
        );
        assert.equal(
          plan.master_origin_consensus.masters_conflicted,
          plan.planned_breakdown.origin_profiles_by_status.conflicted
        );
        assert.equal(plan.deduplication.planned_origin_profile_rows, 2);
        assert.equal(plan.input_summary.listings_with_origin, 2);
        // Any identifier extracted on a non-physical master never receives physical country_of_origin
        const svcIdent = plan.identifiers.find(r => r.master_product_id === MASTER_SVC);
        if (svcIdent) {
          assert.equal(svcIdent.country_of_origin, null);
        }
      }
    });

    it('propagates master_products.entity_type in fetchListingRecords and filters DB non-physical masters in upsertOriginProfiles', async () => {
      const MASTER_PHYS = '77777777-7777-4777-8777-777777777701';
      const MASTER_SERVICE = '77777777-7777-4777-8777-777777777702';
      const PROD_SVC = '88888888-8888-4888-8888-888888888802';

      const masterCatalog = [
        {
          id: MASTER_PHYS,
          item_id: null,
          name: 'Dầu ăn Neptune',
          description: 'Xuất xứ: Việt Nam',
          specifications: null,
          entity_type: 'product',
        },
        {
          id: MASTER_SERVICE,
          item_id: null,
          name: 'Gói vay tiêu dùng',
          description: 'Xuất xứ: Hoa Kỳ',
          specifications: null,
          entity_type: 'service',
        },
      ];
      const productCatalog = [
        {
          id: PROD_SVC,
          cluster_id: MASTER_SERVICE,
          item_id: null,
          title: 'Gói vay tiêu dùng',
          description: 'Xuất xứ: Hoa Kỳ',
          attributes: null,
          url: 'https://bank.example.vn/loan',
        },
      ];
      const upsertedMasterIds: string[] = [];

      const mockRateClient = {
        from(table: string) {
          return {
            select(_cols?: string) {
              const state: { inIds?: string[]; gtId?: string } = {};
              const builder = {
                eq() {
                  return builder;
                },
                not() {
                  return builder;
                },
                in(_col: string, vals: string[]) {
                  state.inIds = vals;
                  if (table === 'master_products') {
                    return Promise.resolve({
                      data: masterCatalog.filter(m => vals.includes(m.id)),
                      error: null,
                    });
                  }
                  return builder;
                },
                gt(_col: string, val: string) {
                  state.gtId = val;
                  return builder;
                },
                order() {
                  return builder;
                },
                limit(n: number) {
                  if (table === 'products') {
                    const scoped = state.inIds
                      ? productCatalog.filter(p => state.inIds!.includes(p.cluster_id))
                      : productCatalog;
                    const filtered = state.gtId ? scoped.filter(p => p.id > state.gtId!) : scoped;
                    return Promise.resolve({ data: filtered.slice(0, n), error: null });
                  }
                  if (table === 'master_products') {
                    const filtered = state.gtId
                      ? masterCatalog.filter(m => m.id > state.gtId!)
                      : masterCatalog;
                    return Promise.resolve({ data: filtered.slice(0, n), error: null });
                  }
                  return Promise.resolve({ data: [], error: null });
                },
              };
              return builder;
            },
            upsert(rows: readonly ProductOriginProfileBackfillRow[]) {
              for (const row of rows) {
                upsertedMasterIds.push(row.master_product_id);
              }
              return {
                select() {
                  return Promise.resolve({
                    data: rows.map(r => ({ master_product_id: r.master_product_id })),
                    error: null,
                  });
                },
              };
            },
          };
        },
      } as unknown as SupabaseClient;

      const repo = createSupabaseOriginBackfillRepository(mockRateClient);
      const fetched = await repo.fetchListingRecords!({ limit: 10 });
      const svcRecords = fetched.records.filter(r => r.master_product_id === MASTER_SERVICE);
      const physRecords = fetched.records.filter(r => r.master_product_id === MASTER_PHYS);
      assert.ok(svcRecords.length >= 2);
      assert.ok(svcRecords.every(r => r.entity_type === 'service'));
      assert.ok(physRecords.length >= 1);
      assert.ok(physRecords.every(r => r.entity_type === 'product'));

      // Even if a JSON snapshot omitted entity_type, upsertOriginProfiles filters DB service masters
      const writeRes = await repo.upsertOriginProfiles([
        {
          master_product_id: MASTER_PHYS,
          country_of_origin: 'VN',
          origin_status: 'resolved',
          conflicting_countries: null,
          provenance: DB_EXTRACTED_PROVENANCE,
          source_url: null,
          source_listing_count: 1,
          verified_at: null,
        },
        {
          master_product_id: MASTER_SERVICE,
          country_of_origin: 'US',
          origin_status: 'resolved',
          conflicting_countries: null,
          provenance: DB_EXTRACTED_PROVENANCE,
          source_url: null,
          source_listing_count: 1,
          verified_at: null,
        },
      ]);
      assert.deepEqual(writeRes, {
        attempted: 2,
        inserted: 1,
        skippedDuplicates: 0,
        skippedOrphaned: 1,
      });
      assert.deepEqual(upsertedMasterIds, [MASTER_PHYS]);
    });

    it('counts only listing signals for source_listing_count so master specs never inflate counts by +1 (DOS/Rate#4428)', () => {
      const MASTER_WITH_2_LISTINGS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa4428';
      const MASTER_SPEC_ONLY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb4428';
      const MASTER_SPEC_CONFLICT = 'cccccccc-cccc-4ccc-8ccc-cccccccc4428';
      const MASTER_SNAPSHOT_DEFAULT = 'dddddddd-dddd-4ddd-8ddd-dddddddd4428';

      const plan = planOriginBackfill([
        // Master spec (priority 2) + 2 corroborating listings (priority 1) + 1 disagreeing listing
        {
          id: 'master-2l-spec',
          master_product_id: MASTER_WITH_2_LISTINGS,
          name: 'Sữa Meiji Infant Formula',
          specifications: { custom_fields: { origin_country: 'Nhật Bản' } },
          source_priority: 2,
        },
        {
          id: 'master-2l-listing-1',
          master_product_id: MASTER_WITH_2_LISTINGS,
          title: 'Sữa Meiji 800g',
          attributes: [{ name: 'Xuất xứ', value: 'Japan' }],
          source_url: 'https://shop-a.example.vn/meiji',
          source_priority: 1,
        },
        {
          id: 'master-2l-listing-2',
          master_product_id: MASTER_WITH_2_LISTINGS,
          title: 'Sữa Meiji nội địa Nhật',
          attributes: [{ name: 'Xuất xứ', value: 'Nhật Bản' }],
          source_url: 'https://shop-b.example.vn/meiji',
          source_priority: 1,
        },
        {
          id: 'master-2l-listing-disagree',
          master_product_id: MASTER_WITH_2_LISTINGS,
          title: 'Sữa Meiji',
          attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
          source_priority: 1,
        },
        // Master spec only (0 corroborating listings) -> source_listing_count === 0
        {
          id: 'master-only-spec',
          master_product_id: MASTER_SPEC_ONLY,
          name: 'Dầu cá Blackmores',
          specifications: { custom_fields: { origin_country: 'Úc' } },
          source_priority: 2,
        },
        // Conflicting master specs (priority 2) -> winning tier has 0 listing signals
        {
          id: 'master-conflict-spec-a',
          master_product_id: MASTER_SPEC_CONFLICT,
          name: 'Kem chống nắng Anessa',
          specifications: { custom_fields: { origin_country: 'Nhật Bản' } },
          source_priority: 2,
        },
        {
          id: 'master-conflict-spec-b',
          master_product_id: MASTER_SPEC_CONFLICT,
          name: 'Kem chống nắng Anessa',
          specifications: { custom_fields: { origin_country: 'Việt Nam' } },
          source_priority: 2,
        },
        {
          id: 'master-conflict-listing-lower',
          master_product_id: MASTER_SPEC_CONFLICT,
          title: 'Kem chống nắng Anessa',
          attributes: [{ name: 'Xuất xứ', value: 'Nhật Bản' }],
          source_priority: 1,
        },
        // Snapshot listings with omitted source_priority (normalized to 0) still count as listings
        {
          id: 'snapshot-listing-1',
          master_product_id: MASTER_SNAPSHOT_DEFAULT,
          title: 'Nước mắm Phú Quốc',
          attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
        },
        {
          id: 'snapshot-listing-2',
          master_product_id: MASTER_SNAPSHOT_DEFAULT,
          title: 'Nước mắm Phú Quốc 500ml',
          attributes: [{ name: 'Xuất xứ', value: 'Vietnam' }],
        },
      ]);

      const withTwoListings = plan.origin_profiles.find(
        p => p.master_product_id === MASTER_WITH_2_LISTINGS
      );
      assert.ok(withTwoListings);
      assert.equal(withTwoListings.origin_status, 'resolved');
      assert.equal(withTwoListings.country_of_origin, 'JP');
      assert.equal(withTwoListings.source_listing_count, 2);

      const specOnly = plan.origin_profiles.find(p => p.master_product_id === MASTER_SPEC_ONLY);
      assert.ok(specOnly);
      assert.equal(specOnly.origin_status, 'resolved');
      assert.equal(specOnly.country_of_origin, 'AU');
      assert.equal(specOnly.source_listing_count, 0);

      const specConflict = plan.origin_profiles.find(
        p => p.master_product_id === MASTER_SPEC_CONFLICT
      );
      assert.ok(specConflict);
      assert.equal(specConflict.origin_status, 'conflicted');
      assert.deepEqual(specConflict.conflicting_countries, ['JP', 'VN']);
      assert.equal(specConflict.source_listing_count, 0);

      const snapshotDefault = plan.origin_profiles.find(
        p => p.master_product_id === MASTER_SNAPSHOT_DEFAULT
      );
      assert.ok(snapshotDefault);
      assert.equal(snapshotDefault.origin_status, 'resolved');
      assert.equal(snapshotDefault.country_of_origin, 'VN');
      assert.equal(snapshotDefault.source_listing_count, 2);
    });

    it('slices --input + --limit at master_product_id cluster boundaries without splitting multi-listing clusters (DOS/Rate#4428)', async () => {
      const CLUSTER_A = '11111111-1111-4111-8111-111111114428';
      const CLUSTER_B = '22222222-2222-4222-8222-222222224428';
      const CLUSTER_C = '33333333-3333-4333-8333-333333334428';

      // Interleaved snapshot: CLUSTER_A has rows at indices 0, 2, 4 (conflicting CN vs VN),
      // CLUSTER_B has rows at indices 1, 3 (both JP), CLUSTER_C at index 5 (TH).
      const snapshotRecords: OriginBackfillListingRecord[] = [
        {
          id: 'a-1',
          master_product_id: CLUSTER_A,
          title: 'Bỉm Merries Size M',
          attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
          source_url: 'https://shop-1.example.vn/merries',
          source_priority: 1,
        },
        {
          id: 'b-1',
          master_product_id: CLUSTER_B,
          title: 'Sữa Meiji Step 800g',
          attributes: [{ name: 'Xuất xứ', value: 'Nhật Bản' }],
          source_url: 'https://shop-1.example.vn/meiji',
          source_priority: 1,
        },
        {
          id: 'a-2',
          // Uppercase UUID via cluster_id alias must still stay in CLUSTER_A
          cluster_id: CLUSTER_A.toUpperCase(),
          title: 'Bỉm Merries Size M nội địa',
          attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
          source_url: 'https://shop-2.example.vn/merries',
          source_priority: 1,
        },
        {
          id: 'b-2',
          master_product_id: CLUSTER_B,
          title: 'Sữa Meiji Step 800g chính hãng',
          attributes: [{ name: 'Xuất xứ', value: 'Japan' }],
          source_url: 'https://shop-2.example.vn/meiji',
          source_priority: 1,
        },
        {
          id: 'a-3-pii-sibling',
          master_product_id: CLUSTER_A,
          title: 'Bỉm Merries Size M',
          description: 'Liên hệ mua sỉ: wholesale.contact@example.vn',
          attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
          source_priority: 1,
        },
        {
          id: 'c-1',
          master_product_id: CLUSTER_C,
          title: 'Dầu gội Thái Lan',
          attributes: [{ name: 'Xuất xứ', value: 'Thái Lan' }],
          source_priority: 1,
        },
      ];

      // limit = 1 seeds CLUSTER_A and pulls ALL CLUSTER_A rows (indices 0, 2, 4),
      // keeping CLUSTER_B and CLUSTER_C excluded while detecting CLUSTER_A's CN/VN conflict.
      const limitOnePlan = planOriginBackfill(snapshotRecords, { limit: 1 });
      assert.equal(limitOnePlan.input_summary.total_records_received, 6);
      assert.equal(limitOnePlan.input_summary.records_processed, 3);
      assert.equal(limitOnePlan.origin_profiles.length, 1);
      assert.deepEqual(limitOnePlan.origin_profiles[0], {
        master_product_id: CLUSTER_A,
        country_of_origin: null,
        origin_status: 'conflicted',
        conflicting_countries: ['CN', 'VN'],
        provenance: DB_EXTRACTED_PROVENANCE,
        source_url: 'https://shop-1.example.vn/merries',
        source_listing_count: 3,
        verified_at: null,
      });

      // limit = 2 seeds CLUSTER_A and CLUSTER_B, pulling all 5 rows for both masters
      // while excluding CLUSTER_C.
      const limitTwoPlan = planOriginBackfill(snapshotRecords, { limit: 2 });
      assert.equal(limitTwoPlan.input_summary.records_processed, 5);
      assert.deepEqual(
        limitTwoPlan.origin_profiles.map(p => ({
          id: p.master_product_id,
          status: p.origin_status,
          country: p.country_of_origin,
          count: p.source_listing_count,
        })),
        [
          { id: CLUSTER_A, status: 'conflicted', country: null, count: 3 },
          { id: CLUSTER_B, status: 'resolved', country: 'JP', count: 2 },
        ]
      );

      // Verify end-to-end CLI --input + --limit preserves full cluster and Zero-PII audit
      // over expanded sibling rows (a-3-pii-sibling email probe beyond raw limit index).
      let stdoutText = '';
      let cliProbes: readonly string[] = [];
      const cliReport = await runOriginBackfillCli(
        ['--input', 'fmcg-clusters.json', '--limit', '1', '--compact'],
        {
          statSync: () => ({ isFile: () => true, isDirectory: () => false, size: 2048 }),
          readFileSync: () => JSON.stringify(snapshotRecords),
          writeStdout: chunk => {
            stdoutText += chunk;
          },
          assertZeroPii: (serialized, probes) => {
            cliProbes = probes ?? [];
            return assertZeroPiiSerializedReport(serialized, probes);
          },
        }
      );
      assert.ok(cliReport);
      assert.equal(cliReport.limit, 1);
      assert.equal(cliReport.input_summary.total_records_received, 6);
      assert.equal(cliReport.input_summary.records_processed, 3);
      assert.equal(cliReport.planned_breakdown.origin_profiles_by_status.conflicted, 1);
      assert.equal(cliReport.planned_breakdown.origin_profiles_by_status.resolved, 0);
      assert.equal(cliReport.zero_pii_audit.passed, true);
      assert.ok(cliProbes.includes('wholesale.contact@example.vn'));
      assert.equal(stdoutText.includes('wholesale.contact@example.vn'), false);
    });

    it('plumbs master_products.brand in fetchListingRecords and planOriginBackfill to block brand-mismatched listing origins (DOS/Rate#5469)', async () => {
      const MASTER_VIEWSONIC = '99999999-9999-4999-8999-999999995469';
      const MASTER_DELL = '99999999-9999-4999-8999-999999995470';
      const PROD_TWOLF = '88888888-8888-4888-8888-888888885469';
      const PROD_DELL = '88888888-8888-4888-8888-888888885470';

      const masterCatalog = [
        {
          id: MASTER_VIEWSONIC,
          item_id: null,
          name: 'ViewSonic VX2758-C-MH',
          brand: 'ViewSonic',
          description: null,
          specifications: null,
          entity_type: 'product',
        },
        {
          id: MASTER_DELL,
          item_id: null,
          name: 'Dell UltraSharp U2424H',
          brand: 'Dell',
          description: null,
          specifications: null,
          entity_type: 'product',
        },
      ];
      const productCatalog = [
        {
          id: PROD_TWOLF,
          cluster_id: MASTER_VIEWSONIC,
          item_id: null,
          title: 'Màn hình ViewSonic VX2758-C-MH 27 inch',
          description: null,
          attributes: [
            { name: 'Thương hiệu', value: 'T-WOLF' },
            { name: 'Xuất xứ (Made in)', value: 'Anh' },
          ],
          url: 'https://tiki.vn/viewsonic-vx2758-c-mh-p123',
        },
        {
          id: PROD_DELL,
          cluster_id: MASTER_DELL,
          item_id: null,
          title: 'Màn hình Dell UltraSharp U2424H',
          description: null,
          attributes: [
            { name: 'Thương hiệu', value: 'Dell Technologies' },
            { name: 'Xuất xứ (Made in)', value: 'Trung Quốc' },
          ],
          url: 'https://tiki.vn/dell-u2424h-p456',
        },
      ];

      let masterSelectColumns = '';
      const mockRateClient = {
        from(table: string) {
          return {
            select(cols?: string) {
              if (table === 'master_products' && typeof cols === 'string') {
                masterSelectColumns = cols;
              }
              const state: { inIds?: string[]; gtId?: string } = {};
              const builder = {
                eq() {
                  return builder;
                },
                not() {
                  return builder;
                },
                in(_col: string, vals: string[]) {
                  state.inIds = vals;
                  if (table === 'master_products') {
                    return Promise.resolve({
                      data: masterCatalog.filter(m => vals.includes(m.id)),
                      error: null,
                    });
                  }
                  return builder;
                },
                gt(_col: string, val: string) {
                  state.gtId = val;
                  return builder;
                },
                order() {
                  return builder;
                },
                limit(n: number) {
                  if (table === 'products') {
                    const scoped = state.inIds
                      ? productCatalog.filter(p => state.inIds!.includes(p.cluster_id))
                      : productCatalog;
                    const filtered = state.gtId ? scoped.filter(p => p.id > state.gtId!) : scoped;
                    return Promise.resolve({ data: filtered.slice(0, n), error: null });
                  }
                  if (table === 'master_products') {
                    const filtered = state.gtId
                      ? masterCatalog.filter(m => m.id > state.gtId!)
                      : masterCatalog;
                    return Promise.resolve({ data: filtered.slice(0, n), error: null });
                  }
                  return Promise.resolve({ data: [], error: null });
                },
              };
              return builder;
            },
          };
        },
      } as unknown as SupabaseClient;

      const repo = createSupabaseOriginBackfillRepository(mockRateClient);
      const fetched = await repo.fetchListingRecords!({ limit: 10 });
      assert.ok(
        masterSelectColumns.includes('brand'),
        'fetchListingRecords must select master_products.brand'
      );

      const viewSonicRecords = fetched.records.filter(
        r => r.master_product_id === MASTER_VIEWSONIC
      );
      assert.ok(viewSonicRecords.length >= 2);
      assert.ok(viewSonicRecords.every(r => r.brand === 'ViewSonic'));

      const plan = planOriginBackfill(fetched.records);
      assert.equal(
        plan.origin_profiles.find(p => p.master_product_id === MASTER_VIEWSONIC),
        undefined,
        'ViewSonic profile must not resolve GB from T-WOLF brand-mismatched listing'
      );
      assert.equal(plan.rejections.by_reason.brand_mismatch_origin, 1);

      const dellProfile = plan.origin_profiles.find(p => p.master_product_id === MASTER_DELL);
      assert.ok(dellProfile);
      assert.equal(dellProfile.origin_status, 'resolved');
      assert.equal(dellProfile.country_of_origin, 'CN');

      // Snapshot input where listing has blank or conflicting top-level `brand` defers to priority-2 master `brand`
      const snapshotForward: OriginBackfillListingRecord[] = [
        {
          id: 'listing-twolf-blank',
          master_product_id: MASTER_VIEWSONIC,
          title: 'ViewSonic VX2758-C-MH',
          brand: '',
          attributes: [
            { name: 'Brand', value: 'T-WOLF' },
            { name: 'Made in', value: 'United Kingdom' },
          ],
          source_priority: 1,
        },
        {
          id: 'listing-twolf-wrong-brand',
          master_product_id: MASTER_VIEWSONIC,
          title: 'ViewSonic VX2758-C-MH',
          brand: 'T-WOLF',
          attributes: [
            { name: 'Brand', value: 'T-WOLF' },
            { name: 'Made in', value: 'United Kingdom' },
          ],
          source_priority: 1,
        },
        {
          id: 'master-viewsonic',
          master_product_id: MASTER_VIEWSONIC,
          name: 'ViewSonic VX2758-C-MH',
          brand: 'ViewSonic',
          source_priority: 2,
        },
      ];
      const forwardPlan = planOriginBackfill(snapshotForward);
      const reversePlan = planOriginBackfill([...snapshotForward].reverse());
      assert.equal(forwardPlan.origin_profiles.length, 0);
      assert.equal(reversePlan.origin_profiles.length, 0);
      assert.equal(forwardPlan.rejections.by_reason.brand_mismatch_origin, 2);
      assert.equal(reversePlan.rejections.by_reason.brand_mismatch_origin, 2);

      // Malformed non-string `brand` in snapshot JSON (e.g. numeric 123) is safely ignored without throwing
      const numericBrandPlan = planOriginBackfill([
        {
          id: 'listing-numeric-brand',
          master_product_id: MASTER_DELL,
          title: 'Dell Monitor',
          brand: 123 as unknown as string,
          attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
          source_priority: 1,
        },
      ]);
      assert.equal(numericBrandPlan.origin_profiles.length, 1);
      assert.equal(numericBrandPlan.origin_profiles[0]?.country_of_origin, 'CN');
    });
  });
});
