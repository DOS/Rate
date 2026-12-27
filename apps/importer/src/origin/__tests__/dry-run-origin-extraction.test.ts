import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ALL_DB_CERTIFICATION_TYPES,
  BUILTIN_ORIGIN_DRY_RUN_FIXTURES,
  ZERO_PII_REJECTION_REASONS,
  assertZeroPiiSerializedReport,
  auditSerializedOutputForPii,
  isOriginDryRunDirectExecution,
  parseDryRunCliArgs,
  parseDryRunFixturesJson,
  runOriginExtractionDryRun,
  runOriginExtractionDryRunCli,
} from '../dry-run-origin-extraction.js';
import {
  DB_CERTIFICATION_VERIFICATION_STATUS,
  DB_EXTRACTED_PROVENANCE,
  EXTRACTED_CERTIFICATION_TYPES,
  EXTRACTED_IDENTIFIER_TYPES,
} from '../product-origin-extractor.js';

describe('dry-run-origin-extraction (Phase 2.5 benchmark & CLI, DOS/Rate#4367)', () => {
  describe('Built-in multi-category Vietnamese retail benchmark fixtures', () => {
    it('produces 100% deterministic read-only summary report across repeated runs', () => {
      const first = runOriginExtractionDryRun(BUILTIN_ORIGIN_DRY_RUN_FIXTURES, {
        fixtureSource: 'builtin_fixtures',
        includeListings: true,
        includeDbRows: true,
        strictZeroPii: true,
      });
      const second = runOriginExtractionDryRun(BUILTIN_ORIGIN_DRY_RUN_FIXTURES, {
        fixtureSource: 'builtin_fixtures',
        includeListings: true,
        includeDbRows: true,
        strictZeroPii: true,
      });

      assert.equal(JSON.stringify(first, null, 2), JSON.stringify(second, null, 2));
      assert.equal(first.mode, 'dry_run_read_only');
      assert.equal(first.db_writes, 0);
      assert.equal(first.network_calls, 0);
      assert.equal(first.fixture_source, 'builtin_fixtures');
      assert.equal(first.total_listings, BUILTIN_ORIGIN_DRY_RUN_FIXTURES.length);
    });

    it('exercises every identifier type, VN certification type, and Zero-PII rejection reason', () => {
      const report = runOriginExtractionDryRun(BUILTIN_ORIGIN_DRY_RUN_FIXTURES, {
        fixtureSource: 'builtin_fixtures',
        includeListings: true,
        includeDbRows: true,
        strictZeroPii: true,
      });

      // Every identifier type must be exercised by the built-in benchmark.
      for (const idType of EXTRACTED_IDENTIFIER_TYPES) {
        assert.ok(
          report.identifiers.by_type[idType] >= 1,
          `Expected built-in fixtures to exercise identifier type "${idType}"`
        );
      }

      // Every VN regulatory certification type must be exercised.
      for (const certType of EXTRACTED_CERTIFICATION_TYPES) {
        assert.ok(
          report.certifications.by_type[certType] >= 1,
          `Expected built-in fixtures to exercise certification type "${certType}"`
        );
      }
      assert.equal(report.certifications.all_unverified_crawler_extracted, true);

      // Every Zero-PII rejection reason must be exercised.
      for (const reason of ZERO_PII_REJECTION_REASONS) {
        assert.ok(
          report.rejections.zero_pii_by_reason[reason] >= 1,
          `Expected built-in fixtures to exercise Zero-PII rejection reason "${reason}"`
        );
      }
      assert.ok(report.rejections.by_reason.sentinel_origin >= 1);
      assert.ok(report.rejections.by_reason.ambiguous_origin >= 1);
      assert.ok(report.rejections.by_reason.non_gtin_format >= 1);

      // Verify expected multi-category coverage keys (lexicographically sorted).
      const categoryKeys = Object.keys(report.by_category);
      assert.deepEqual(categoryKeys, [...categoryKeys].sort());
      for (const expectedCategory of [
        'adversarial_origin',
        'adversarial_pii',
        'appliances',
        'cameras',
        'cosmetics',
        'food_supplements',
        'laptops',
        'phones',
      ]) {
        assert.ok(
          report.by_category[expectedCategory],
          `Missing expected category "${expectedCategory}"`
        );
      }

      // Physical country_of_origin stays separate from gs1_prefix_country.
      assert.equal(report.country_of_origin.by_country.CN, 1);
      assert.equal(report.country_of_origin.by_country.VN, 2);
      assert.equal(report.country_of_origin.by_country.FR, 1);
      assert.equal(report.country_of_origin.by_country.JP, 1);
      assert.equal(report.country_of_origin.by_country.MY, 1);
      assert.equal(report.country_of_origin.gs1_prefix_by_country.US, 1);
      assert.equal(report.country_of_origin.missing_count, 3);

      // Camera fixture must produce zero ISO certifications and fail closed on sentinel origin.
      const cameraOutcome = report.listings?.find(
        item => item.id === 'vn-camera-sony-a7iv-negative-iso'
      );
      assert.ok(cameraOutcome);
      assert.equal(cameraOutcome.certification_count, 0);
      assert.equal(cameraOutcome.country_of_origin, null);
      assert.ok(cameraOutcome.rejected.some(r => r.reason === 'sentinel_origin'));

      // Adversarial Zero-PII bundle must emit 0 identifiers and 0 certifications.
      const piiOutcome = report.listings?.find(item => item.id === 'adversarial-zero-pii-bundle');
      assert.ok(piiOutcome);
      assert.equal(piiOutcome.identifier_count, 0);
      assert.equal(piiOutcome.certification_count, 0);
      assert.ok(piiOutcome.rejected.length >= 10);
    });

    it('maps extracted identifiers and certifications in memory through DB row mappers cleanly', () => {
      const report = runOriginExtractionDryRun(BUILTIN_ORIGIN_DRY_RUN_FIXTURES, {
        includeDbRows: true,
        strictZeroPii: true,
      });

      assert.ok(report.db_rows);
      assert.equal(report.db_row_mapping.identifier_rows_count, report.identifiers.total);
      assert.equal(report.db_row_mapping.certification_rows_count, report.certifications.total);
      assert.equal(report.db_rows.identifiers.length, report.identifiers.total);
      assert.equal(report.db_rows.certifications.length, report.certifications.total);
      assert.equal(report.db_row_mapping.all_identifier_provenance_valid, true);
      assert.equal(report.db_row_mapping.all_certification_status_valid, true);
      assert.equal(report.db_row_mapping.all_certification_provenance_valid, true);

      for (const row of report.db_rows.identifiers) {
        assert.equal(row.provenance, DB_EXTRACTED_PROVENANCE);
        assert.match(row.master_product_id, /^[0-9a-f-]{36}$/);
      }

      for (const row of report.db_rows.certifications) {
        assert.equal(row.provenance, DB_EXTRACTED_PROVENANCE);
        assert.equal(row.verification_status, DB_CERTIFICATION_VERIFICATION_STATUS);
        assert.ok(ALL_DB_CERTIFICATION_TYPES.includes(row.cert_type));
      }

      const dbCertTotal = Object.values(report.db_row_mapping.certification_rows_by_db_type).reduce(
        (sum, count) => sum + count,
        0
      );
      assert.equal(dbCertTotal, report.db_row_mapping.certification_rows_count);
      for (const dbCertType of ALL_DB_CERTIFICATION_TYPES) {
        assert.ok(
          report.db_row_mapping.certification_rows_by_db_type[dbCertType] >= 1,
          `Expected DB cert type "${dbCertType}" to be mapped at least once`
        );
      }
    });

    it('assigns deterministic synthetic master_product_id UUIDs when records omit them', () => {
      const report = runOriginExtractionDryRun(
        [
          {
            ean: '8934588012112',
            description: 'Xuất xứ: Việt Nam\nSố ĐKSP: 5432/2021/ĐKSP',
          },
        ],
        { includeDbRows: true, includeListings: true, strictZeroPii: true }
      );

      assert.equal(report.listings?.[0]?.id, 'listing-1');
      assert.equal(report.listings?.[0]?.category, 'uncategorized');
      assert.equal(
        report.db_rows?.identifiers[0]?.master_product_id,
        '00000000-0000-4000-8000-000000000001'
      );
      assert.equal(
        report.db_rows?.certifications[0]?.master_product_id,
        '00000000-0000-4000-8000-000000000001'
      );
    });
  });

  describe('Zero-PII serialized output assertion', () => {
    it('guarantees zero raw IMEI, IMEISV, serial, phone, or 12-digit CCCD/MST leaks in full JSON', () => {
      const report = runOriginExtractionDryRun(BUILTIN_ORIGIN_DRY_RUN_FIXTURES, {
        includeListings: true,
        includeDbRows: true,
        strictZeroPii: true,
      });

      assert.equal(report.zero_pii_audit.passed, true);
      assert.equal(report.zero_pii_audit.violation_count, 0);
      assert.deepEqual(report.zero_pii_audit.violation_categories, []);
      assert.ok(report.zero_pii_audit.checked_probe_count >= 10);

      const serialized = JSON.stringify(report, null, 2);
      const rawSecrets = [
        '490154203237518',
        '356789012345678',
        '3567890123456789',
        'C02ZN123MD6R',
        'F2LZN0123456',
        '18001068',
        '1800 1068',
        '0909123456',
        '0909.123.456',
        '+84 28 3812 3456',
        '079092001233',
        '001095012343',
        '0301234567-001',
      ];
      for (const secret of rawSecrets) {
        assert.ok(
          !serialized.includes(secret),
          `Serialized dry-run report must never contain raw PII/device token`
        );
      }

      const verified = assertZeroPiiSerializedReport(serialized, rawSecrets);
      assert.equal(verified.passed, true);
      assert.equal(verified.violation_count, 0);
    });

    it('detects injected raw IMEI, branch MST, phone, and probe leaks without echoing raw values', () => {
      const cases: ReadonlyArray<{
        label: string;
        payload: string;
        probes?: readonly string[];
        expectedCategory: string;
        secret: string;
      }> = [
        {
          label: '15-digit IMEI',
          payload: JSON.stringify({ leak: '490154203237518' }),
          expectedCategory: 'raw_imei_pattern',
          secret: '490154203237518',
        },
        {
          label: '16-digit IMEISV',
          payload: JSON.stringify({ leak: '3567890123456789' }),
          expectedCategory: 'raw_imei_pattern',
          secret: '3567890123456789',
        },
        {
          label: '10+3 branch MST',
          payload: JSON.stringify({ leak: '0301234567-001' }),
          expectedCategory: 'raw_branch_mst_pattern',
          secret: '0301234567-001',
        },
        {
          label: 'VN hotline',
          payload: JSON.stringify({ leak: '18001068' }),
          expectedCategory: 'raw_vn_hotline_pattern',
          secret: '18001068',
        },
        {
          label: 'VN mobile number',
          payload: JSON.stringify({ leak: '0909123456' }),
          expectedCategory: 'raw_vn_phone_pattern',
          secret: '0909123456',
        },
        {
          label: 'VN +84 phone',
          payload: JSON.stringify({ leak: '+84 28 3812 3456' }),
          expectedCategory: 'raw_vn_phone_pattern',
          secret: '+84 28 3812 3456',
        },
        {
          label: 'VN dot-formatted phone',
          payload: JSON.stringify({ leak: '0909.123.456' }),
          expectedCategory: 'raw_dot_phone_pattern',
          secret: '0909.123.456',
        },
        {
          label: '12-digit CCCD probe',
          payload: JSON.stringify({ leak: '079092001233' }),
          probes: ['079092001233'],
          expectedCategory: 'forbidden_probe_matched',
          secret: '079092001233',
        },
        {
          label: 'separator-stripped probe digits',
          payload: JSON.stringify({ leak: '079092001233' }),
          probes: ['0790-9200-1233'],
          expectedCategory: 'forbidden_probe_digits_matched',
          secret: '079092001233',
        },
      ];

      for (const tc of cases) {
        const audit = auditSerializedOutputForPii(tc.payload, tc.probes);
        assert.equal(audit.passed, false, `Expected failure for ${tc.label}`);
        assert.ok(
          audit.violation_categories.includes(tc.expectedCategory),
          `Expected category ${tc.expectedCategory} for ${tc.label}, got ${audit.violation_categories.join(', ')}`
        );
        assert.throws(
          () => assertZeroPiiSerializedReport(tc.payload, tc.probes),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.ok(!err.message.includes(tc.secret), 'Error message must not echo raw PII');
            return true;
          }
        );
      }
    });

    it('auto-harvests sensitive probes from external records even without forbidden_pii_probes', () => {
      const report = runOriginExtractionDryRun(
        [
          {
            id: 'external-scraped-item',
            barcode: '490154203237518',
            attributes: {
              'MST 079092001233': '079092001233',
              'Số seri': 'SN-PERSONAL-9988',
            },
            description: 'CCCD: 001095012343\nHotline: 1800 1068',
          },
        ],
        { includeListings: true, includeDbRows: true, strictZeroPii: true }
      );

      assert.equal(report.zero_pii_audit.passed, true);
      assert.ok(report.zero_pii_audit.checked_probe_count >= 4);
      assert.equal(report.identifiers.total, 0);
      assert.ok(report.rejections.zero_pii_total >= 4);
    });

    it('allows marketplace numeric IDs in source_url and supports chunked probe batches', () => {
      const report = runOriginExtractionDryRun(
        [
          {
            id: 'shopee-numeric-url-item',
            category: 'phones',
            ean: '8934588012112',
            source_url: 'https://shopee.vn/item-i.0909123456.123456789012345',
            attributes: { 'Xuất xứ': 'Việt Nam' },
          },
        ],
        { includeListings: true, includeDbRows: true, strictZeroPii: true }
      );
      assert.equal(report.zero_pii_audit.passed, true);
      assert.equal(
        report.db_rows?.identifiers[0]?.source_url,
        'https://shopee.vn/item-i.0909123456.123456789012345'
      );

      // Chunked probe audit (> 500 probes) still catches a leaked probe in chunk 2.
      const manyProbes = Array.from(
        { length: 650 },
        (_, idx) => `SN-BATCH-${String(idx).padStart(6, '0')}`
      );
      const cleanAudit = auditSerializedOutputForPii(JSON.stringify({ ok: true }), manyProbes);
      assert.equal(cleanAudit.passed, true);
      assert.equal(cleanAudit.checked_probe_count, 650);

      const leakedAudit = auditSerializedOutputForPii(
        JSON.stringify({ leak: 'SN-BATCH-000600' }),
        manyProbes
      );
      assert.equal(leakedAudit.passed, false);
      assert.ok(leakedAudit.violation_categories.includes('forbidden_probe_matched'));
    });
  });

  describe('Input validation, JSON fixture parsing, and CLI argument handling', () => {
    it('handles empty listing arrays cleanly', () => {
      const report = runOriginExtractionDryRun([], { fixtureSource: 'empty' });
      assert.equal(report.total_listings, 0);
      assert.equal(report.coverage.listings_with_any_identifier_pct, 0);
      assert.equal(report.coverage.listings_with_country_of_origin_pct, 0);
      assert.equal(report.db_row_mapping.identifier_rows_count, 0);
      assert.equal(report.zero_pii_audit.passed, true);
    });

    it('rejects non-array inputs and non-plain record entries', () => {
      assert.throws(() => runOriginExtractionDryRun('bad' as unknown as readonly []), TypeError);
      assert.throws(
        () => runOriginExtractionDryRun([null as unknown as Record<string, never>]),
        TypeError
      );
    });

    it('parses top-level array, listings envelope, and records envelope JSON fixtures', () => {
      const asArray = parseDryRunFixturesJson(
        JSON.stringify([{ title: 'A', ean: '8934588012112' }])
      );
      assert.equal(asArray.length, 1);

      const asListings = parseDryRunFixturesJson(
        JSON.stringify({ listings: [{ title: 'B', ean: '89345887' }] })
      );
      assert.equal(asListings.length, 1);

      const asRecords = parseDryRunFixturesJson(
        JSON.stringify({ records: [{ title: 'C', ean: '036000291452' }] })
      );
      assert.equal(asRecords.length, 1);

      assert.throws(() => parseDryRunFixturesJson(''), /empty/i);
      assert.throws(() => parseDryRunFixturesJson('{bad json'), /Invalid fixture JSON/);
      assert.throws(() => parseDryRunFixturesJson('{"other":[]}'), /listings.*records/i);
      assert.throws(
        () => parseDryRunFixturesJson('[{"__proto__":{"polluted":true}}]'),
        /Forbidden key/
      );
    });

    it('parses valid CLI args and fails closed on write/unknown flags', () => {
      assert.deepEqual(parseDryRunCliArgs([]), {
        ok: true,
        help: false,
        inputPath: null,
        includeListings: false,
        includeDbRows: false,
        compact: false,
      });

      assert.deepEqual(
        parseDryRunCliArgs([
          '--',
          '--input',
          'fixtures/sample.json',
          '--include-listings',
          '--include-db-rows',
          '--compact',
        ]),
        {
          ok: true,
          help: false,
          inputPath: 'fixtures/sample.json',
          includeListings: true,
          includeDbRows: true,
          compact: true,
        }
      );

      assert.deepEqual(parseDryRunCliArgs(['--input=fixtures/alt.json']), {
        ok: true,
        help: false,
        inputPath: 'fixtures/alt.json',
        includeListings: false,
        includeDbRows: false,
        compact: false,
      });

      assert.equal(parseDryRunCliArgs(['--help']).ok, true);
      assert.equal(parseDryRunCliArgs(['--apply']).ok, false);
      assert.equal(parseDryRunCliArgs(['--write']).ok, false);
      assert.equal(parseDryRunCliArgs(['--unknown']).ok, false);
      assert.equal(parseDryRunCliArgs(['--input']).ok, false);
      assert.equal(parseDryRunCliArgs(['--input=']).ok, false);
      assert.equal(parseDryRunCliArgs(['bad\u0000arg']).ok, false);
    });

    it('executes CLI cleanly for built-in fixtures, custom JSON files, and --help without side effects', () => {
      let stdout = '';
      const builtInReport = runOriginExtractionDryRunCli(['--compact'], {
        writeStdout: chunk => {
          stdout += chunk;
        },
      });
      assert.ok(builtInReport);
      assert.equal(builtInReport.fixture_source, 'builtin_fixtures');
      const parsedOut = JSON.parse(stdout) as { mode: string; zero_pii_audit: { passed: boolean } };
      assert.equal(parsedOut.mode, 'dry_run_read_only');
      assert.equal(parsedOut.zero_pii_audit.passed, true);

      let fileStdout = '';
      const fileReport = runOriginExtractionDryRunCli(['--input', 'mock-fixtures.json'], {
        statSync: () => ({ isFile: () => true, size: 128 }),
        readFileSync: () =>
          JSON.stringify([
            {
              id: 'mock-1',
              category: 'cosmetics',
              ean: '3337875597388',
              description: 'Xuất xứ: Pháp\nSố CBMP: 189456/22/CBMP-QLD',
            },
          ]),
        writeStdout: chunk => {
          fileStdout += chunk;
        },
      });
      assert.ok(fileReport);
      assert.equal(fileReport.fixture_source, 'file:mock-fixtures.json');
      assert.equal(fileReport.total_listings, 1);
      assert.equal(fileReport.country_of_origin.by_country.FR, 1);
      assert.equal(fileReport.certifications.by_type.cosmetic_notification, 1);
      assert.ok(fileStdout.includes('"fixture_source": "file:mock-fixtures.json"'));

      // Non-regular file and oversized file must fail closed.
      assert.throws(
        () =>
          runOriginExtractionDryRunCli(['--input', 'some-dir'], {
            statSync: () => ({ isFile: () => false, size: 0 }),
          }),
        /not a regular file/
      );
      assert.throws(
        () =>
          runOriginExtractionDryRunCli(['--input', 'huge.json'], {
            statSync: () => ({ isFile: () => true, size: 25 * 1024 * 1024 }),
          }),
        /maximum size/
      );

      let helpOut = '';
      const helpRes = runOriginExtractionDryRunCli(['--help'], {
        writeStdout: chunk => {
          helpOut += chunk;
        },
      });
      assert.equal(helpRes, null);
      assert.ok(helpOut.includes('Usage: origin:dry-run'));
    });

    it('detects direct execution accurately and never triggers CLI on import', () => {
      const thisFile = fileURLToPath(import.meta.url);
      const targetModulePath = path.resolve(
        path.dirname(thisFile),
        '../dry-run-origin-extraction.ts'
      );
      const targetUrl = pathToFileURL(targetModulePath).href;

      assert.equal(isOriginDryRunDirectExecution(thisFile, targetUrl), false);
      assert.equal(isOriginDryRunDirectExecution(targetModulePath, targetUrl), true);
      assert.equal(isOriginDryRunDirectExecution(undefined, targetUrl), false);
    });
  });

  describe('Wave 58X nested custom_fields PII probes & master origin consensus (DOS/Rate#4402)', () => {
    it('harvests sensitive PII probes from nested specifications.custom_fields and rejects them cleanly', () => {
      const report = runOriginExtractionDryRun(
        [
          {
            id: 'nested-pii-1',
            master_product_id: '00000000-0000-4000-8000-0000000000a1',
            specifications: {
              custom_fields: {
                origin_country: 'Japan',
                IMEI: '490154203237518',
                'Số điện thoại': '0909123456',
              },
            },
          },
        ],
        { includeListings: true, includeDbRows: true, strictZeroPii: true }
      );
      assert.equal(report.zero_pii_audit.passed, true);
      assert.ok(report.zero_pii_audit.checked_probe_count >= 2);
      assert.equal(report.country_of_origin.by_country.JP, 1);
      assert.equal(report.master_origin_consensus.masters_resolved, 1);
      const serialized = JSON.stringify(report);
      assert.ok(!serialized.includes('490154203237518'));
      assert.ok(!serialized.includes('0909123456'));
    });

    it('applies master-level origin consensus across sibling listings and fails closed on conflicts', () => {
      const masterA = '00000000-0000-4000-8000-0000000000b1';
      const masterB = '00000000-0000-4000-8000-0000000000b2';
      const report = runOriginExtractionDryRun(
        [
          {
            id: 'a-mpn',
            master_product_id: masterA,
            source_priority: 1,
            attributes: [{ name: 'Model', value: 'MDHA4SA/A' }],
          },
          {
            id: 'a-master',
            master_product_id: masterA,
            source_priority: 2,
            specifications: { custom_fields: { origin_country: 'Vietnam' } },
          },
          {
            id: 'b-mpn-vn',
            master_product_id: masterB,
            source_priority: 1,
            attributes: [
              { name: 'Model', value: 'VA1650' },
              { name: 'Xuất xứ', value: 'Việt Nam' },
            ],
          },
          {
            id: 'b-sibling-cn',
            master_product_id: masterB,
            source_priority: 1,
            attributes: [{ name: 'Xuất xứ', value: 'Trung Quốc' }],
          },
        ],
        { includeDbRows: true, strictZeroPii: true }
      );

      assert.equal(report.master_origin_consensus.masters_evaluated, 2);
      assert.equal(report.master_origin_consensus.masters_resolved, 1);
      assert.equal(report.master_origin_consensus.masters_conflicted, 1);
      assert.equal(report.master_origin_consensus.by_country.VN, 1);

      const masterARows = report.db_rows!.identifiers.filter(r => r.master_product_id === masterA);
      assert.equal(masterARows.length, 2);
      for (const row of masterARows) {
        assert.equal(row.country_of_origin, 'VN');
      }

      const masterBRows = report.db_rows!.identifiers.filter(r => r.master_product_id === masterB);
      assert.equal(masterBRows.length, 1);
      assert.equal(masterBRows[0]?.country_of_origin, null);
    });

    it('normalizes mixed-case UUIDs, truncates fractional source_priority, and harvests numeric PII probes in custom_fields', () => {
      const upperMaster = '00000000-0000-4000-8000-0000000000A1';
      const lowerMaster = upperMaster.toLowerCase();
      const report = runOriginExtractionDryRun(
        [
          {
            id: 'mixed-case-1',
            master_product_id: upperMaster,
            source_priority: 1.5,
            attributes: [{ name: 'Model', value: 'VA1650' }],
          },
          {
            id: 'mixed-case-2',
            cluster_id: lowerMaster,
            source_priority: 1,
            specifications: {
              custom_fields: {
                origin_country: 'Japan',
                hotline: 18001068,
              },
            },
          },
        ],
        { includeDbRows: true, strictZeroPii: true }
      );

      assert.equal(report.master_origin_consensus.masters_evaluated, 1);
      assert.equal(report.master_origin_consensus.masters_resolved, 1);
      assert.equal(report.master_origin_consensus.by_country.JP, 1);
      assert.equal(report.db_rows!.identifiers[0]?.master_product_id, lowerMaster);
      assert.equal(report.db_rows!.identifiers[0]?.country_of_origin, 'JP');
      assert.equal(report.zero_pii_audit.passed, true);
      assert.ok(report.zero_pii_audit.checked_probe_count >= 1);
      assert.ok(!JSON.stringify(report).includes('18001068'));
    });

    it('extracts custom_fields.origin_country and audits nested PII even with 205+ flat attributes', () => {
      const manyFlatAttrs = Array.from({ length: 210 }, (_, idx) => ({
        name: `Spec ${idx}`,
        value: `Val ${idx}`,
      }));
      const report = runOriginExtractionDryRun(
        [
          {
            id: 'many-flat-attrs-with-custom-fields',
            master_product_id: '00000000-0000-4000-8000-0000000000c1',
            attributes: manyFlatAttrs,
            specifications: {
              custom_fields: {
                origin_country: 'Switzerland',
                IMEI: '490154203237518',
                'Số điện thoại': '0909123456',
              },
            },
          },
        ],
        { includeListings: true, includeDbRows: true, strictZeroPii: true }
      );

      assert.equal(report.zero_pii_audit.passed, true);
      assert.ok(report.zero_pii_audit.checked_probe_count >= 2);
      assert.equal(report.country_of_origin.by_country.CH, 1);
      assert.equal(report.master_origin_consensus.by_country.CH, 1);
      const serialized = JSON.stringify(report);
      assert.ok(!serialized.includes('490154203237518'));
      assert.ok(!serialized.includes('0909123456'));
    });

    it('plumbs master brand into extractProductOrigin to reject brand-mismatched listing origins (DOS/Rate#5469)', () => {
      const masterId = '00000000-0000-4000-8000-000000005469';
      const report = runOriginExtractionDryRun(
        [
          {
            id: 'viewsonic-twolf-listing-blank',
            master_product_id: masterId,
            source_priority: 1,
            title: 'ViewSonic VX2758-C-MH',
            brand: '   ',
            attributes: [
              { name: 'Thương hiệu', value: 'T-WOLF' },
              { name: 'Xuất xứ (Made in)', value: 'Anh' },
            ],
          },
          {
            id: 'viewsonic-twolf-listing-wrong',
            master_product_id: masterId,
            source_priority: 1,
            title: 'ViewSonic VX2758-C-MH',
            brand: 'T-WOLF',
            attributes: [
              { name: 'Thương hiệu', value: 'T-WOLF' },
              { name: 'Xuất xứ (Made in)', value: 'Anh' },
            ],
          },
          {
            id: 'viewsonic-master',
            master_product_id: masterId,
            source_priority: 2,
            name: 'ViewSonic VX2758-C-MH',
            brand: 'ViewSonic',
          },
        ],
        { includeListings: true, strictZeroPii: true }
      );

      assert.equal(report.country_of_origin.resolved_count, 0);
      assert.equal(report.master_origin_consensus.masters_resolved, 0);
      assert.equal(report.rejections.by_reason.brand_mismatch_origin, 2);
      assert.equal(report.listings![0]?.country_of_origin, null);
      assert.equal(report.listings![1]?.country_of_origin, null);

      // Non-string `brand` in snapshot JSON does not throw
      const numericBrandReport = runOriginExtractionDryRun([
        {
          id: 'numeric-brand-listing',
          master_product_id: '00000000-0000-4000-8000-000000005470',
          brand: 123 as unknown as string,
          attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
        },
      ]);
      assert.equal(numericBrandReport.country_of_origin.by_country.VN, 1);
    });
  });
});
