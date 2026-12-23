/**
 * Smoke test for the built @repo/crawlers & @repo/shared-data entry points.
 * Imports by package name (Node self-reference via "exports"), the same way
 * DOS/Rate-Services consumes the engine from its vendor/rate checkout.
 * Run after `pnpm --filter @repo/shared-data build && pnpm --filter @repo/crawlers build`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const crawlers = await import('@repo/crawlers');
for (const name of [
  'ProductNormalizer',
  'detectCategorySlug',
  'EntityMatcher',
  'AiSpecEnricher',
  'getAiSpecEnrichmentJsonSchema',
  'sanitizeSpecifications',
  'mergeProductSpecifications',
  'cloneAiEnrichmentResponse',
  'AiReviewAnalyzer',
  'getAiReviewBatchJsonSchema',
  'computeReviewWeight',
  'ShopeeIngestionPipeline',
  'createImporterLogger',
  'sanitizeAiGeneratedText',
  'computeRetryDelayMs',
  'resolveItemModelMode',
  'UnkeyableProductTitleError',
  'NonNewListingError',
  'BrandMismatchError',
  'brandsConflict',
  'evaluateElectronicsDraftPublish',
  'isDraftPublishable',
  'isSourcedSeedModelKey',
  'isFullySourcedSeed',
  'qualifyingChains',
  'computeGs1Mod10CheckDigit',
  'lookupGs1PrefixCountry',
  'validateAndNormalizeGtin',
  'normalizeOriginCountryIso2',
  'extractMarketCodes',
  'extractRegulatoryCertifications',
  'mapCertificationTypeToDb',
  'mapExtractedIdentifierToDbRow',
  'mapExtractedCertificationToDbRow',
  'extractProductOrigin',
  'runOriginExtractionDryRun',
  'collectSensitivePiiProbes',
  'auditSerializedOutputForPii',
  'assertZeroPiiSerializedReport',
  'parseDryRunFixturesJson',
  'parseDryRunCliArgs',
  'runOriginExtractionDryRunCli',
  'isOriginDryRunDirectExecution',
  'planOriginBackfill',
  'runOriginBackfill',
  'assertZeroPiiBackfillPayload',
  'validateIdentifierBackfillRow',
  'validateCertificationBackfillRow',
  'normalizeSafeSourceUrl',
  'chunkRows',
  'createSupabaseOriginBackfillRepository',
  'parseOriginBackfillCliArgs',
  'runOriginBackfillCli',
  'isOriginBackfillDirectExecution',
  'planProductOriginAttestations',
  'runProductOriginAttestations',
  'runRevocationOutboxDrain',
  'deduplicateAndSortCertifications',
  'parseOriginAttestCliArgs',
  'runOriginAttestCli',
  'isOriginAttestDirectExecution',
]) {
  assert.equal(typeof crawlers[name], 'function', `@repo/crawlers is missing export ${name}`);
}
// Item model rollout flag (DOS/Rate#1151, #1984): Rate-Services reads the same env name.
assert.equal(crawlers.ITEM_MODEL_ENV, 'RATE_ITEM_MODEL');
assert.deepEqual([...crawlers.ITEM_MODEL_MODES], ['item', 'nullable_variant']);
assert.equal(crawlers.resolveItemModelMode(undefined), 'item');
assert.equal(crawlers.resolveItemModelMode('off'), 'item');
assert.equal(crawlers.resolveItemModelMode('nullable_variant'), 'nullable_variant');
assert.equal(typeof crawlers.EntityMatcher.prototype.resolveItemAndVariant, 'function');
assert.equal(crawlers.UNKEYED_MODEL_SEGMENT, 'unkeyed');
assert.equal(
  typeof crawlers.MAX_SPEC_CACHE_ENTRIES,
  'number',
  '@repo/crawlers is missing export MAX_SPEC_CACHE_ENTRIES'
);
assert.ok(
  crawlers.SERVICE_CATEGORY_SLUGS instanceof Set &&
    crawlers.SERVICE_CATEGORY_SLUGS.has('credit-cards') &&
    crawlers.SERVICE_CATEGORY_SLUGS.has('vps-hosting'),
  '@repo/crawlers is missing export SERVICE_CATEGORY_SLUGS'
);
assert.ok(
  crawlers.WAVE_E5_SERVICE_CATEGORY_SLUGS instanceof Set &&
    crawlers.WAVE_E5_SERVICE_CATEGORY_SLUGS.has('credit-cards'),
  '@repo/crawlers is missing export WAVE_E5_SERVICE_CATEGORY_SLUGS'
);
assert.ok(
  crawlers.WAVE_E6_PRODUCT_CATEGORY_SLUGS instanceof Set &&
    crawlers.WAVE_E6_PRODUCT_CATEGORY_SLUGS.has('monitors') &&
    crawlers.WAVE_E6_PRODUCT_CATEGORY_SLUGS.has('cameras'),
  '@repo/crawlers is missing export WAVE_E6_PRODUCT_CATEGORY_SLUGS'
);
assert.ok(
  crawlers.WAVE_E6_SERVICE_CATEGORY_SLUGS instanceof Set &&
    crawlers.WAVE_E6_SERVICE_CATEGORY_SLUGS.has('vps-hosting'),
  '@repo/crawlers is missing export WAVE_E6_SERVICE_CATEGORY_SLUGS'
);

// Publish predicate for sourced electronics drafts (DOS/Rate#1996): Rate-Services wires it
// into its price-spread auditor.
assert.equal(crawlers.MIN_PUBLISH_LISTINGS, 1);
assert.equal(crawlers.MIN_PUBLISH_CHAINS, 1);
assert.ok(Array.isArray(crawlers.SOURCED_SEED_SETS) && crawlers.SOURCED_SEED_SETS.length > 0);
{
  const pp = await import('@repo/crawlers/shopee/publish-predicate');
  for (const name of [
    'evaluateElectronicsDraftPublish',
    'isDraftPublishable',
    'isSourcedSeedModelKey',
    'isFullySourcedSeed',
    'unsourcedSpecGroups',
    'qualifyingChains',
  ]) {
    assert.equal(typeof pp[name], 'function', `publish-predicate subpath is missing ${name}`);
  }
  assert.equal(pp.isSourcedSeedModelKey('apple:iphone-17e:256gb'), true);
  assert.equal(pp.isSourcedSeedModelKey('khac:unknown:128gb'), false);
  const listing = platform => ({
    platform,
    price_current: 10_000_000,
    availability: 'in_stock',
  });
  // A master needs a category and an image to publish (DOS/Rate#3573).
  const goodMaster = model_key => ({
    model_key,
    category_id: '11111111-1111-4111-8111-111111111111',
    images: ['https://cdn.example.com/p/a.jpg'],
  });
  const publish = listings =>
    pp.evaluateElectronicsDraftPublish({
      master: goodMaster('apple:iphone-17e:256gb'),
      listings,
      categoryPriceFloor: 1_000_000,
    });
  assert.equal(publish([listing('fptshop'), listing('hoanghamobile')]).publishable, true);
  // Rule of DOS/Rate#3487: one crawl listing of any stock state or price is enough; none is not.
  assert.equal(publish([listing('fptshop')]).publishable, true);
  assert.equal(
    publish([{ ...listing('fptshop'), availability: 'discontinued' }]).publishable,
    true
  );
  assert.equal(publish([]).publishable, false);
  // Fail closed: a master with no category or no image never publishes (DOS/Rate#3573).
  const bare = pp.evaluateElectronicsDraftPublish({
    master: { model_key: 'apple:iphone-17e:256gb' },
    listings: [listing('fptshop')],
  });
  assert.equal(bare.publishable, false);
  assert.deepEqual(bare.blockers, ['no_category', 'no_image']);
  // Dual-variant tablet seed (has_5g: null) stays sourced and publishable (DOS/Rate#2027).
  assert.equal(pp.isSourcedSeedModelKey('apple:ipad-air-m4-11:128gb'), true);
  assert.equal(
    pp.evaluateElectronicsDraftPublish({
      master: goodMaster('apple:ipad-air-m4-11:128gb'),
      listings: [listing('fptshop'), listing('hoanghamobile')],
      categoryPriceFloor: 1_000_000,
    }).publishable,
    true
  );
}

const { createImporterLogger } = await import('@repo/crawlers/shopee/logger');
assert.equal(typeof createImporterLogger, 'function', 'logger subpath export is broken');

const { ArenaSpecSyncer } = await import('@repo/crawlers/shopee/arena-spec-syncer');
assert.equal(typeof ArenaSpecSyncer, 'function', 'ArenaSpecSyncer subpath export is broken');

const { FLAGSHIP_DEVICES_TO_SEED } = await import('@repo/crawlers/shopee/flagship-seed-data');
assert.ok(FLAGSHIP_DEVICES_TO_SEED.length > 0, 'flagship-seed-data subpath export is empty');
const dualTabletSeed = FLAGSHIP_DEVICES_TO_SEED.find(
  s => s.model_key === 'apple:ipad-air-m4-11:128gb'
);
assert.equal(dualTabletSeed?.has_5g, null, 'dual-variant tablet seed must export has_5g=null');
assert.equal(
  FLAGSHIP_DEVICES_TO_SEED.find(s => s.model_key === 'xiaomi:pad-7-pro:256gb')?.has_5g,
  false,
  'Wi-Fi-only tablet seed must keep has_5g=false'
);
assert.equal(
  FLAGSHIP_DEVICES_TO_SEED.find(s => s.model_key === 'apple:iphone-17e:256gb')?.has_5g,
  true,
  '5G phone seed must keep has_5g=true'
);

const { runMasterSpecsBackfill, auditMasterSpecs } =
  await import('@repo/crawlers/shopee/jobs/backfill-specs');
assert.equal(
  typeof runMasterSpecsBackfill,
  'function',
  'runMasterSpecsBackfill subpath export is broken'
);
assert.equal(typeof auditMasterSpecs, 'function', 'auditMasterSpecs subpath export is broken');

const { runProductPointsAiJob } = await import('@repo/crawlers/shopee/jobs/product-points-ai');
assert.equal(
  typeof runProductPointsAiJob,
  'function',
  'runProductPointsAiJob subpath export is broken'
);

const { resolveGroundedClusterLabel, mergeAndSelectAiProductPoints } =
  await import('@repo/crawlers/shopee/product-points-ai-prompt');
assert.equal(
  typeof resolveGroundedClusterLabel,
  'function',
  'resolveGroundedClusterLabel subpath export is broken'
);
assert.equal(
  typeof mergeAndSelectAiProductPoints,
  'function',
  'mergeAndSelectAiProductPoints subpath export is broken'
);

{
  const originMod = await import('@repo/crawlers/origin/product-origin-extractor');
  assert.equal(
    typeof originMod.extractProductOrigin,
    'function',
    'origin/product-origin-extractor subpath export is broken'
  );
  const sample = originMod.extractProductOrigin({
    title: 'iPhone 16 Pro Max 256GB VN/A',
    ean: '8934588012112',
    attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
    description: 'Chứng nhận hợp quy ICT: QCVN 117:2023/BTTTT',
  });
  assert.equal(sample.country_of_origin, 'VN');
  assert.equal(sample.market_code, 'VN/A');
  assert.equal(sample.identifiers[0]?.gtin14, '08934588012112');
  assert.equal(sample.certifications[0]?.cert_type, 'ict_conformity');
  assert.equal(sample.certifications[0]?.verification_status, 'unverified');
  assert.equal(sample.certifications[0]?.source, 'crawler_extracted');
}

{
  const dryRunMod = await import('@repo/crawlers/origin/dry-run-origin-extraction');
  assert.equal(
    typeof dryRunMod.runOriginExtractionDryRun,
    'function',
    'origin/dry-run-origin-extraction subpath export is broken'
  );
  assert.ok(
    Array.isArray(dryRunMod.BUILTIN_ORIGIN_DRY_RUN_FIXTURES) &&
      dryRunMod.BUILTIN_ORIGIN_DRY_RUN_FIXTURES.length >= 8,
    'BUILTIN_ORIGIN_DRY_RUN_FIXTURES must export multi-category fixtures'
  );
  const dryRunReport = dryRunMod.runOriginExtractionDryRun(
    dryRunMod.BUILTIN_ORIGIN_DRY_RUN_FIXTURES,
    { fixtureSource: 'smoke_test', strictZeroPii: true }
  );
  assert.equal(dryRunReport.mode, 'dry_run_read_only');
  assert.equal(dryRunReport.db_writes, 0);
  assert.equal(dryRunReport.network_calls, 0);
  assert.equal(dryRunReport.zero_pii_audit.passed, true);
  assert.equal(dryRunReport.zero_pii_audit.violation_count, 0);
  assert.ok(dryRunReport.db_row_mapping.identifier_rows_count > 0);
  assert.ok(dryRunReport.db_row_mapping.certification_rows_count > 0);
}

{
  const backfillMod = await import('@repo/crawlers/origin/backfill-origin-records');
  assert.equal(
    typeof backfillMod.runOriginBackfill,
    'function',
    'origin/backfill-origin-records subpath export is broken'
  );
  assert.equal(
    backfillMod.PRODUCT_IDENTIFIERS_CONFLICT_TARGET,
    'master_product_id,identifier_type,normalized_value'
  );
  const dryBackfill = await backfillMod.runOriginBackfill(
    crawlers.BUILTIN_ORIGIN_DRY_RUN_FIXTURES,
    { inputSource: 'smoke_test' }
  );
  assert.equal(dryBackfill.mode, 'dry_run');
  assert.equal(dryBackfill.apply, false);
  assert.equal(dryBackfill.writes.identifier_chunks_executed, 0);
  assert.equal(dryBackfill.writes.certification_chunks_executed, 0);
  assert.equal(dryBackfill.zero_pii_audit.passed, true);
  assert.ok(dryBackfill.deduplication.planned_identifier_rows > 0);
  assert.ok(dryBackfill.deduplication.planned_certification_rows > 0);
}

const {
  ProductSpecificationsSchema,
  CustomFieldsSchema,
  SUPPORTED_RETAIL_INGESTION_PLATFORMS,
  HttpUrlSchema,
  isValidSupabaseHttpUrl,
  isValidSupabaseApiKey,
  seedingRiskPenalty,
} = await import('@repo/shared-data');
const { sanitizeCustomFields, mergeCustomFields } = await import('@repo/shared-data/rules');
assert.equal(typeof CustomFieldsSchema?.safeParse, 'function', 'CustomFieldsSchema export broken');
assert.equal(typeof sanitizeCustomFields, 'function', 'sanitizeCustomFields rules export broken');
assert.equal(typeof mergeCustomFields, 'function', 'mergeCustomFields rules export broken');
assert.deepEqual(
  [...SUPPORTED_RETAIL_INGESTION_PLATFORMS],
  ['avakids', 'pharmacity', 'kidsplaza', 'concung']
);
assert.equal(
  typeof ProductSpecificationsSchema?.safeParse,
  'function',
  '@repo/shared-data is broken'
);
assert.equal(HttpUrlSchema.safeParse('https://shopee.vn/item-i.1.2').success, true);
assert.equal(
  HttpUrlSchema.safeParse('https://user:pass@shopee.vn/item-i.1.2').success,
  false,
  'HttpUrlSchema must reject embedded URL credentials'
);
assert.equal(
  HttpUrlSchema.safeParse('https://shopee.vn/item\u0000-i.1.2').success,
  false,
  'HttpUrlSchema must reject control characters'
);
assert.equal(isValidSupabaseHttpUrl('https://example.supabase.co'), true);
assert.equal(
  isValidSupabaseHttpUrl('https://user:pass@example.supabase.co'),
  false,
  'isValidSupabaseHttpUrl must reject embedded credentials'
);
assert.equal(
  isValidSupabaseHttpUrl('https://example.supabase.co?x=1'),
  false,
  'isValidSupabaseHttpUrl must reject query strings'
);
assert.equal(isValidSupabaseApiKey('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.valid'), true);
assert.equal(
  isValidSupabaseApiKey('bad key with spaces'),
  false,
  'isValidSupabaseApiKey must reject whitespace'
);
assert.equal(
  isValidSupabaseApiKey('short'),
  false,
  'isValidSupabaseApiKey must reject too-short keys'
);
assert.equal(
  seedingRiskPenalty(true, 10),
  0,
  'seedingRiskPenalty must reject non-number arguments'
);

// Scripts that execute on import (test-ai-enricher, test-review-analyzer,
// run-ingestion-test) must stay private. Resolve only, never import them.
for (const script of ['test-ai-enricher', 'test-review-analyzer', 'run-ingestion-test']) {
  assert.throws(
    () => import.meta.resolve(`@repo/crawlers/shopee/${script}`),
    { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
    `@repo/crawlers/shopee/${script} must not be exported`
  );
}

// Type declarations must ship with the entry points.
const require = createRequire(import.meta.url);
const pkgDir = require.resolve('@repo/crawlers/package.json').replace(/package\.json$/, '');
for (const dts of [
  'dist/index.d.ts',
  'dist/shopee/types.d.ts',
  'dist/shopee/logger.d.ts',
  'dist/shopee/arena-spec-syncer.d.ts',
  'dist/shopee/flagship-seed-data.d.ts',
  'dist/shopee/jobs/backfill-specs.d.ts',
  'dist/shopee/jobs/product-points-ai.d.ts',
  'dist/shopee/product-points-ai-prompt.d.ts',
  'dist/shopee/publish-predicate.d.ts',
  'dist/origin/product-origin-extractor.d.ts',
  'dist/origin/dry-run-origin-extraction.d.ts',
  'dist/origin/backfill-origin-records.d.ts',
  'dist/origin/attest-product-origins.d.ts',
]) {
  assert.ok(fs.existsSync(pkgDir + dts), `Missing type declarations: ${dts}`);
}

console.log('✅ @repo/crawlers & @repo/shared-data dist entry points resolve by package name.');
