#!/usr/bin/env node
// Replays every file in supabase/migrations twice, in order, on a throwaway
// PostgreSQL 17 container shaped like the shared Supabase project, then
// exercises the RPCs the web app and workers call. Catches what CREATE
// FUNCTION does not: plpgsql bodies are only resolved when they run, so a
// wrong column or a missing schema privilege surfaces on the first call.
//
// The deployable ledger is DOS/DOS.Me (see scripts/check-migration-drift.mjs);
// this test keeps the reference copy here honest before it is synced there.
//
// Usage: node scripts/test-migration-replay.mjs   (needs Docker)

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { readMigrations, startRateDb } from './lib/rate-db.mjs';

const migrations = readMigrations();
const container = `rate-migration-replay-${process.pid}`;
const removeContainer = () =>
  spawnSync('docker', ['rm', '--force', container], { timeout: 30_000 });

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    removeContainer();
    process.exit(130);
  });
}

try {
  // Every migration applies cleanly and is idempotent (each is applied twice).
  const { sql, asRole } = startRateDb({
    name: container,
    passes: 2,
    migrations,
  });

  // PII stays hidden from the public API roles.
  assert.throws(
    () => asRole('anon', 'SELECT phone FROM rate.merchants'),
    /permission denied for table merchants/
  );
  assert.throws(
    () => asRole('anon', 'SELECT * FROM rate.price_alerts'),
    /permission denied for table price_alerts/
  );
  assert.throws(
    () => asRole('anon', 'SELECT contact_email FROM rate.businesses'),
    /permission denied for table businesses/
  );
  assert.throws(
    () => asRole('anon', 'SELECT * FROM rate.business_members'),
    /permission denied for table business_members/
  );

  // Column-level ACL hardening (20270105180000): neither anon nor authenticated
  // may select sensitive/internal columns (or table-wide *) on rate.businesses
  // or rate.business_listings; authenticator and rate_worker have zero access.
  const businessesDeniedCols = [
    'contact_email',
    'contact_phone',
    'tax_id',
    'dos_organization_id',
    'verified_by',
    'created_by',
    'metadata',
  ];
  const businessListingsDeniedCols = [
    'claim_id',
    'moderation_note',
    'reviewed_by',
    'reviewed_at',
    'created_by',
    'metadata',
  ];
  for (const role of ['anon', 'authenticated']) {
    assert.throws(
      () => asRole(role, 'SELECT * FROM rate.businesses'),
      /permission denied for table businesses/
    );
    assert.throws(
      () => asRole(role, 'SELECT * FROM rate.business_listings'),
      /permission denied for table business_listings/
    );
    for (const col of businessesDeniedCols) {
      assert.throws(
        () => asRole(role, `SELECT ${col} FROM rate.businesses`),
        /permission denied for table businesses/,
        `${role} must not select sensitive column rate.businesses.${col}`
      );
    }
    for (const col of businessListingsDeniedCols) {
      assert.throws(
        () => asRole(role, `SELECT ${col} FROM rate.business_listings`),
        /permission denied for table business_listings/,
        `${role} must not select sensitive column rate.business_listings.${col}`
      );
    }
  }
  for (const role of ['authenticator', 'rate_worker']) {
    assert.throws(
      () => asRole(role, 'SELECT id FROM rate.businesses'),
      /permission denied/
    );
    assert.throws(
      () => asRole(role, 'SELECT id FROM rate.business_listings'),
      /permission denied/
    );
  }

  // Populate verified + pending businesses and approved/draft listings so RLS
  // row-level visibility and safe column ACLs are exercised directly as anon
  // and authenticated without status filters.
  sql(`
    INSERT INTO auth.users (id)
    VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701');
    INSERT INTO rate.businesses (
      id, slug, name, primary_type, business_roles, country_code,
      contact_email, contact_phone, tax_id, verification_status,
      verified_by, created_by
    )
    VALUES
      (
        '11111111-1111-4111-8111-111111113701',
        'replay-verified-biz',
        'Replay Verified Business',
        'seller',
        ARRAY['seller']::text[],
        'VN',
        'owner@replay-verified.example',
        '+84901234567',
        '0312345678',
        'verified',
        'replay-moderator',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701'
      ),
      (
        '11111111-1111-4111-8111-111111113702',
        'replay-pending-biz',
        'Replay Pending Business',
        'seller',
        ARRAY['seller']::text[],
        'VN',
        'pending@replay-pending.example',
        NULL,
        NULL,
        'pending',
        NULL,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701'
      );
    INSERT INTO rate.business_listings (
      id, business_id, listing_kind, relationship_role, title, status,
      moderation_note, reviewed_by, reviewed_at, created_by
    )
    VALUES
      (
        '44444444-4444-4444-8444-444444443701',
        '11111111-1111-4111-8111-111111113701',
        'product',
        'authorized_seller',
        'Approved listing on verified business',
        'approved',
        'Internal approval note',
        'replay-moderator',
        now(),
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701'
      ),
      (
        '44444444-4444-4444-8444-444444443702',
        '11111111-1111-4111-8111-111111113701',
        'service',
        'service_provider',
        'Draft listing on verified business',
        'draft',
        NULL,
        NULL,
        NULL,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701'
      ),
      (
        '44444444-4444-4444-8444-444444443703',
        '11111111-1111-4111-8111-111111113702',
        'product',
        'authorized_seller',
        'Approved listing on pending business',
        'approved',
        NULL,
        NULL,
        NULL,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701'
      );
  `);
  const safeBusinessCols =
    'id, slug, name, legal_name, primary_type, business_roles, country_code, website_url, primary_domain, additional_domains, logo_url, description, verification_status, domain_verified_at, verified_at, created_at, updated_at';
  const safeListingCols =
    'id, business_id, item_id, master_product_id, merchant_id, listing_kind, relationship_role, title, category_slug, summary, website_url, address, province, price_vnd, status, created_at, updated_at';
  for (const role of ['anon', 'authenticated']) {
    assert.equal(
      asRole(
        role,
        `SELECT string_agg(id::text, ',' ORDER BY id) FROM (SELECT ${safeBusinessCols} FROM rate.businesses) b`
      ),
      '11111111-1111-4111-8111-111111113701',
      `${role} RLS exposes only verified businesses via safe public columns`
    );
    assert.equal(
      asRole(
        role,
        `SELECT string_agg(id::text, ',' ORDER BY id) FROM (SELECT ${safeListingCols} FROM rate.business_listings) l`
      ),
      '44444444-4444-4444-8444-444444443701',
      `${role} RLS exposes only approved listings belonging to verified businesses via safe public columns`
    );
  }
  assert.equal(
    asRole(
      'service_role',
      `SELECT contact_email || '|' || tax_id FROM rate.businesses WHERE id = '11111111-1111-4111-8111-111111113701'`
    ),
    'owner@replay-verified.example|0312345678',
    'service_role retains full access to sensitive rate.businesses columns'
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT moderation_note || '|' || reviewed_by FROM rate.business_listings WHERE id = '44444444-4444-4444-8444-444444443701'`
    ),
    'Internal approval note|replay-moderator',
    'service_role retains full access to sensitive rate.business_listings columns'
  );

  sql(`
    INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
    VALUES ('11111111-1111-4111-8111-111111111111', 'shopee', 'shop_1', 'Apple Flagship Store', 'apple-flagship-store', true);
    INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status)
    VALUES ('22222222-2222-4222-8222-222222222222', 'Apple', 'iPhone 16 Pro Max', 'apple_iphone_16_pro_max_256gb', 'iPhone 16 Pro Max 256GB', 'iphone-16-pro-max-256gb', 28990000, 31990000, 1, 'published');
    INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, price_current, url, cluster_id)
    VALUES ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111', 'shopee', 'item_1', 'iPhone 16 Pro Max 256GB VN/A', 28990000, 'https://shopee.vn/item-1', '22222222-2222-4222-8222-222222222222');
  `);

  // Public catalog RPCs work for anon (autocomplete must reach pg_trgm in `sign`).
  assert.equal(
    asRole(
      'anon',
      `SELECT slug FROM rate.search_catalog_autocomplete('iPhone 16', 5)`
    ),
    'iphone-16-pro-max-256gb'
  );
  assert.equal(
    asRole(
      'anon',
      `SELECT count(*) > 0 FROM rate.search_master_products(p_search => 'iPhone')`
    ),
    't'
  );
  asRole('anon', 'SELECT count(*) FROM rate.get_category_brand_facets(NULL)');

  // Votes cannot lift a review that is excluded from the rating, and an
  // excluded review never counts toward the product rating.
  sql(`INSERT INTO auth.users (id) VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    INSERT INTO rate.reviews (id, product_id, rating_star, comment, reviewer_type)
    VALUES ('44444444-4444-4444-8444-444444444444', '33333333-3333-4333-8333-333333333333', 5, 'Máy dùng rất mượt, pin trâu suốt cả ngày.', 'user');
    INSERT INTO rate.review_flags (review_id, verdict, include_in_rating, detector, detector_version, input_hash)
    VALUES ('44444444-4444-4444-8444-444444444444', 'unanalyzed', false, 'replay', 'v1', 'h');
    INSERT INTO rate.review_votes (review_id, voter_id, vote) VALUES ('44444444-4444-4444-8444-444444444444', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'up');
    SELECT rate.refresh_review_vote_counts('44444444-4444-4444-8444-444444444444');
    SELECT rate.refresh_master_product_rating('22222222-2222-4222-8222-222222222222');`);
  assert.equal(
    sql(
      `SELECT helpfulness_weight FROM rate.reviews WHERE id = '44444444-4444-4444-8444-444444444444'`
    ),
    '0.00'
  );
  assert.equal(
    sql(`SELECT coalesce(authentic_review_count, 0) || '|' || coalesce(user_rating_weighted, 0)
      FROM rate.master_products WHERE id = '22222222-2222-4222-8222-222222222222'`),
    '0|0.00'
  );

  // anon crowd signals: accepted, but only small object payloads.
  assert.ok(
    asRole(
      'anon',
      `SELECT state FROM rate.enqueue_crowd_verify_signal('shopee', 'https://shopee.vn/item-9', 'item_9', 'shop_1', '{"price": 1}'::jsonb)`
    ).length > 0
  );
  for (const payload of [
    `jsonb_build_object('blob', repeat('x', 20000))`,
    `'[1,2]'::jsonb`,
  ]) {
    assert.throws(
      () =>
        asRole(
          'anon',
          `SELECT * FROM rate.enqueue_crowd_verify_signal('shopee', 'https://shopee.vn/item-10', 'item_10', NULL, ${payload})`
        ),
      /Invalid crowd verification payload/
    );
  }

  // Service-only maintenance RPCs: closed to anon, working for service_role.
  for (const fn of [
    `rate.refresh_master_market_stats('22222222-2222-4222-8222-222222222222')`,
    'rate.purge_completed_crawl_jobs(14)',
  ]) {
    assert.throws(
      () => asRole('anon', `SELECT ${fn}`),
      /permission denied for function/
    );
    asRole('service_role', `SELECT ${fn}`);
  }
  // The purge removes old terminal jobs and keeps recent and pending ones.
  sql(`ALTER TABLE rate.crawl_jobs DISABLE TRIGGER USER;
    UPDATE rate.crawl_jobs SET status = 'done', updated_at = now() - interval '30 days';
    ALTER TABLE rate.crawl_jobs ENABLE TRIGGER USER;`);
  const stale = Number(sql(`SELECT count(*) FROM rate.crawl_jobs`));
  assert.ok(stale > 0, 'the crowd signal above created a crawl job');
  for (const item of ['item_12', 'item_13']) {
    asRole(
      'anon',
      `SELECT state FROM rate.enqueue_crowd_verify_signal('shopee', 'https://shopee.vn/${item}', '${item}', NULL, '{}'::jsonb)`
    );
  }
  sql(
    `UPDATE rate.crawl_jobs SET status = 'done' WHERE platform_item_id = 'item_13';`
  );
  assert.equal(
    asRole('service_role', 'SELECT rate.purge_completed_crawl_jobs(14)'),
    String(stale)
  );
  assert.equal(
    sql(
      `SELECT string_agg(platform_item_id || ':' || status, ',' ORDER BY platform_item_id) FROM rate.crawl_jobs`
    ),
    'item_12:pending,item_13:done',
    'pending and recently finished jobs survive the purge'
  );

  // The merchant-trust view stays owner-rights: anon reads offers through it.
  asRole('anon', `SELECT count(*) FROM rate.v_products_with_merchant_trust`);
  // Crowd signals must target the marketplace's own host.
  assert.throws(
    () =>
      asRole(
        'anon',
        `SELECT * FROM rate.enqueue_crowd_verify_signal('shopee', 'https://evil.example/shopee.vn/item-12', 'item_12', NULL, '{}'::jsonb)`
      ),
    /Target URL host does not match the platform/
  );
  // An anonymous crowd signal never supersedes a live crawl of another type.
  sql(
    `SELECT * FROM rate.enqueue_crawl_job('crawl_listing', 'shopee', '{}'::jsonb, 'https://shopee.vn/item-77', 'item_77', NULL, 0, NULL)`
  );
  assert.equal(
    asRole(
      'anon',
      `SELECT state FROM rate.enqueue_crowd_verify_signal('shopee', 'https://shopee.vn/item-77', 'item_77', NULL, '{}'::jsonb)`
    ),
    'already_queued'
  );
  assert.equal(
    sql(
      `SELECT type || ':' || status FROM rate.crawl_jobs WHERE platform_item_id = 'item_77' ORDER BY created_at`
    ),
    'crawl_listing:pending'
  );

  // Product Origin Phase 2 tables (20270120100000, DOS/Rate#4334):
  // public read-only SELECT for anon/authenticated, zero writes, zero access
  // for authenticator/rate_worker, and GTIN check constraints reject 15-digit IMEIs.
  for (const role of ['authenticator', 'rate_worker']) {
    for (const tbl of [
      'rate.product_identifiers',
      'rate.product_certifications',
    ]) {
      assert.throws(
        () => asRole(role, `SELECT id FROM ${tbl}`),
        /permission denied/,
        `${role} must not read ${tbl}`
      );
    }
  }
  for (const role of ['anon', 'authenticated']) {
    assert.equal(
      asRole(role, 'SELECT count(*) FROM rate.product_identifiers'),
      '0'
    );
    assert.equal(
      asRole(role, 'SELECT count(*) FROM rate.product_certifications'),
      '0'
    );
    assert.throws(
      () =>
        asRole(
          role,
          `INSERT INTO rate.product_identifiers (master_product_id, identifier_type, identifier_value, normalized_value)
           VALUES ('00000000-0000-0000-0000-000000000001', 'ean13', '8934563138165', '8934563138165')`
        ),
      /permission denied/,
      `${role} must not write rate.product_identifiers`
    );
    assert.throws(
      () =>
        asRole(
          role,
          `INSERT INTO rate.product_certifications (master_product_id, cert_type, cert_number, issuing_authority)
           VALUES ('00000000-0000-0000-0000-000000000001', 'vn_cr_ict', 'ICT-001', 'VNTA')`
        ),
      /permission denied/,
      `${role} must not write rate.product_certifications`
    );
  }
  sql(`
    INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, status)
    VALUES ('55555555-5555-4555-8555-555555554334', 'Apple', 'iPhone Origin Test', 'apple_iphone_origin_test', 'iPhone Origin Test', 'iphone-origin-test-4334', 'published')
    ON CONFLICT (id) DO NOTHING;
  `);
  asRole(
    'service_role',
    `INSERT INTO rate.product_identifiers (master_product_id, identifier_type, identifier_value, normalized_value, market_code, gs1_prefix_country, country_of_origin, provenance)
     VALUES ('55555555-5555-4555-8555-555555554334', 'ean13', '8934563138165', '8934563138165', 'VN/A', 'VN', 'CN', 'brand_official')`
  );
  asRole(
    'service_role',
    `INSERT INTO rate.product_certifications (master_product_id, cert_type, cert_number, issuing_authority, vietnamese_sub_label_required, verification_status, provenance)
     VALUES ('55555555-5555-4555-8555-555555554334', 'vn_cr_ict', 'A0123456789012', 'VNTA', true, 'authority_matched', 'regulatory_registry')`
  );
  assert.equal(
    asRole(
      'anon',
      `SELECT normalized_value FROM rate.product_identifiers WHERE master_product_id = '55555555-5555-4555-8555-555555554334'`
    ),
    '8934563138165'
  );
  assert.equal(
    asRole(
      'anon',
      `SELECT cert_number FROM rate.product_certifications WHERE master_product_id = '55555555-5555-4555-8555-555555554334'`
    ),
    'A0123456789012'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_identifiers (master_product_id, identifier_type, identifier_value, normalized_value)
         VALUES ('55555555-5555-4555-8555-555555554334', 'ean13', '356938035643809', '356938035643809')`
      ),
    /product_identifiers_normalized_value_check/,
    '15-digit IMEI must fail GTIN normalized_value CHECK constraint'
  );

  // Product Origin Phase 3 attestation tables (20270120360000, DOS/Rate#4358):
  // public read-only SELECT on rate.product_attestations, zero access on
  // rate.product_attestation_revocation_outbox for anon/authenticated, zero
  // access on both for authenticator/rate_worker, and immutability guard.
  for (const role of ['authenticator', 'rate_worker']) {
    for (const tbl of [
      'rate.product_attestations',
      'rate.product_attestation_revocation_outbox',
    ]) {
      assert.throws(
        () => asRole(role, `SELECT id FROM ${tbl}`),
        /permission denied/,
        `${role} must not read ${tbl}`
      );
    }
  }
  for (const role of ['anon', 'authenticated']) {
    assert.equal(
      asRole(role, 'SELECT count(*) FROM rate.product_attestations'),
      '0'
    );
    assert.throws(
      () =>
        asRole(
          role,
          'SELECT count(*) FROM rate.product_attestation_revocation_outbox'
        ),
      /permission denied/,
      `${role} must not read rate.product_attestation_revocation_outbox`
    );
    assert.throws(
      () =>
        asRole(
          role,
          `INSERT INTO rate.product_attestations (
             master_product_id, chain_id, schema_uid, attestation_uid,
             evidence_bundle_hash, canonical_jcs_bytes, tx_hash,
             verifier_tier, active_cert_count
           ) VALUES (
             '55555555-5555-4555-8555-555555554334', 7979,
             '0x' || repeat('a', 64), '0x' || repeat('b', 64),
             '0x' || repeat('c', 64), '{"ok":true}', '0x' || repeat('d', 64),
             1, 1
           )`
        ),
      /permission denied/,
      `${role} must not write rate.product_attestations`
    );
  }
  const attId = asRole(
    'service_role',
    `INSERT INTO rate.product_attestations (
       master_product_id, chain_id, schema_uid, attestation_uid,
       evidence_bundle_hash, canonical_jcs_bytes, tx_hash,
       verifier_tier, active_cert_count
     ) VALUES (
       '55555555-5555-4555-8555-555555554334', 7979,
       '0x' || repeat('a', 64), '0x' || repeat('b', 64),
       '0x' || repeat('c', 64), '{"gtin14":"08934563138165"}', '0x' || repeat('d', 64),
       1, 1
     ) RETURNING id`
  );
  assert.equal(
    asRole(
      'anon',
      `SELECT canonical_jcs_bytes FROM rate.product_attestations WHERE chain_id = 7979 AND attestation_uid = '0x' || repeat('b', 64)`
    ),
    '{"gtin14":"08934563138165"}'
  );
  // DOS/Rate#4366: INSERT-path superseded_by_uid must reference an existing attestation
  // on the same chain_id and schema_uid.
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_attestations (
           master_product_id, chain_id, schema_uid, attestation_uid,
           evidence_bundle_hash, canonical_jcs_bytes, tx_hash,
           verifier_tier, active_cert_count,
           status, revocation_reason, revoked_at, superseded_by_uid
         ) VALUES (
           '55555555-5555-4555-8555-555555554334', 7979,
           '0x' || repeat('a', 64), '0x' || repeat('8', 64),
           '0x' || repeat('c', 64), '{"gtin14":"08934563138165"}', '0x' || repeat('d', 64),
           1, 1,
           'superseded', 'superseded', now(), '0x' || repeat('7', 64)
         )`
      ),
    /superseded_by_uid .* must reference an existing attestation/,
    'INSERT with nonexistent superseded_by_uid must be rejected by BEFORE INSERT OR UPDATE guard'
  );
  // DOS/Rate#4366: Identical attestation_uid must coexist cleanly across Testnet 3939 and Mainnet 7979.
  const testnetAttId = asRole(
    'service_role',
    `INSERT INTO rate.product_attestations (
       master_product_id, chain_id, schema_uid, attestation_uid,
       evidence_bundle_hash, canonical_jcs_bytes, tx_hash,
       verifier_tier, active_cert_count
     ) VALUES (
       '55555555-5555-4555-8555-555555554334', 3939,
       '0x' || repeat('a', 64), '0x' || repeat('b', 64),
       '0x' || repeat('c', 64), '{"gtin14":"08934563138165","net":"testnet"}', '0x' || repeat('d', 64),
       1, 1
     ) RETURNING id`
  );
  assert.notEqual(
    testnetAttId,
    attId,
    'Testnet 3939 and Mainnet 7979 attestations with identical UID must be distinct rows'
  );
  assert.equal(
    asRole(
      'anon',
      `SELECT canonical_jcs_bytes FROM rate.product_attestations WHERE chain_id = 3939 AND attestation_uid = '0x' || repeat('b', 64)`
    ),
    '{"gtin14":"08934563138165","net":"testnet"}'
  );
  // Duplicate (chain_id, attestation_uid) on the same chain must still fail uniqueness.
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_attestations (
           master_product_id, chain_id, schema_uid, attestation_uid,
           evidence_bundle_hash, canonical_jcs_bytes, tx_hash,
           verifier_tier, active_cert_count
         ) VALUES (
           '55555555-5555-4555-8555-555555554334', 7979,
           '0x' || repeat('a', 64), '0x' || repeat('b', 64),
           '0x' || repeat('c', 64), '{"dup":true}', '0x' || repeat('d', 64),
           1, 1
         )`
      ),
    /uq_rate_product_attestations_chain_uid|duplicate key/,
    'duplicate (chain_id, attestation_uid) on the same chain must fail'
  );
  // Valid INSERT with status = superseded referencing an existing UID on the same chain & schema succeeds.
  asRole(
    'service_role',
    `INSERT INTO rate.product_attestations (
       master_product_id, chain_id, schema_uid, attestation_uid,
       evidence_bundle_hash, canonical_jcs_bytes, tx_hash,
       verifier_tier, active_cert_count,
       status, revocation_reason, revoked_at, superseded_by_uid
     ) VALUES (
       '55555555-5555-4555-8555-555555554334', 3939,
       '0x' || repeat('a', 64), '0x' || repeat('6', 64),
       '0x' || repeat('c', 64), '{"gtin14":"08934563138165","v":1}', '0x' || repeat('d', 64),
       1, 1,
       'superseded', 'superseded', now(), '0x' || repeat('b', 64)
     )`
  );
  // Cross-chain superseded_by_uid (exists only on 3939, not 7979) must be rejected on INSERT.
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_attestations (
           master_product_id, chain_id, schema_uid, attestation_uid,
           evidence_bundle_hash, canonical_jcs_bytes, tx_hash,
           verifier_tier, active_cert_count,
           status, revocation_reason, revoked_at, superseded_by_uid
         ) VALUES (
           '55555555-5555-4555-8555-555555554334', 7979,
           '0x' || repeat('a', 64), '0x' || repeat('5', 64),
           '0x' || repeat('c', 64), '{"gtin14":"08934563138165"}', '0x' || repeat('d', 64),
           1, 1,
           'superseded', 'superseded', now(), '0x' || repeat('6', 64)
         )`
      ),
    /superseded_by_uid .* must reference an existing attestation/,
    'cross-chain superseded_by_uid must be rejected on INSERT'
  );
  // Insert an active attestation on chain 7979 with the same schema_uid for a
  // different master_product_id so we can verify cross-product superseding is blocked.
  asRole(
    'service_role',
    `INSERT INTO rate.product_attestations (
       master_product_id, chain_id, schema_uid, attestation_uid,
       evidence_bundle_hash, canonical_jcs_bytes, tx_hash,
       verifier_tier, active_cert_count
     ) VALUES (
       '22222222-2222-4222-8222-222222222222', 7979,
       '0x' || repeat('a', 64), '0x' || repeat('4', 64),
       '0x' || repeat('c', 64), '{"gtin14":"08934563138172"}', '0x' || repeat('d', 64),
       1, 1
     )`
  );
  // Cross-product superseded_by_uid (exists on same chain & schema, but for another master_product_id) must be rejected on INSERT.
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_attestations (
           master_product_id, chain_id, schema_uid, attestation_uid,
           evidence_bundle_hash, canonical_jcs_bytes, tx_hash,
           verifier_tier, active_cert_count,
           status, revocation_reason, revoked_at, superseded_by_uid
         ) VALUES (
           '55555555-5555-4555-8555-555555554334', 7979,
           '0x' || repeat('a', 64), '0x' || repeat('3', 64),
           '0x' || repeat('c', 64), '{"gtin14":"08934563138165"}', '0x' || repeat('d', 64),
           1, 1,
           'superseded', 'superseded', now(), '0x' || repeat('4', 64)
         )`
      ),
    /superseded_by_uid .* must reference an existing attestation/,
    'cross-product superseded_by_uid must be rejected on INSERT'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_attestations
         SET canonical_jcs_bytes = '{"tampered":true}'
         WHERE id = '${attId}'`
      ),
    /Immutable attestation proof columns/,
    'canonical_jcs_bytes must be immutable after insert'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `DELETE FROM rate.product_attestations WHERE id = '${attId}'`
      ),
    /immutable audit proofs and cannot be deleted/,
    'attestation proofs must not be deletable'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `DELETE FROM rate.master_products WHERE id = '55555555-5555-4555-8555-555555554334'`
      ),
    /foreign key constraint|violates foreign key/,
    'deleting a master_product with attestations must be blocked by ON DELETE RESTRICT'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_attestation_revocation_outbox (
           attestation_id, chain_id, schema_uid, attestation_uid, revocation_reason
         ) VALUES (
           '${attId}', 7979, '0x' || repeat('a', 64), '0x' || repeat('f', 64), 'regulatory_revoked'
         )`
      ),
    /product_attestation_outbox_attestation_fk|violates foreign key/,
    'outbox composite FK must reject mismatched attestation_uid'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_attestation_revocation_outbox (
           attestation_id, chain_id, schema_uid, attestation_uid, revocation_reason
         ) VALUES (
           '${attId}', 3939, '0x' || repeat('a', 64), '0x' || repeat('b', 64), 'regulatory_revoked'
         )`
      ),
    /product_attestation_outbox_attestation_fk|violates foreign key/,
    'outbox composite FK must reject mismatched chain_id'
  );
  asRole(
    'service_role',
    `INSERT INTO rate.product_attestation_revocation_outbox (
       attestation_id, chain_id, schema_uid, attestation_uid, revocation_reason
     ) VALUES (
       '${attId}', 7979, '0x' || repeat('a', 64), '0x' || repeat('b', 64), 'regulatory_revoked'
     )`
  );
  // Same attestation_uid can have an in-flight outbox job on Testnet 3939 simultaneously with Mainnet 7979.
  asRole(
    'service_role',
    `INSERT INTO rate.product_attestation_revocation_outbox (
       attestation_id, chain_id, schema_uid, attestation_uid, revocation_reason
     ) VALUES (
       '${testnetAttId}', 3939, '0x' || repeat('a', 64), '0x' || repeat('b', 64), 'regulatory_revoked'
     )`
  );
  // Duplicate in-flight outbox job for the same (chain_id, attestation_uid) must still fail.
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_attestation_revocation_outbox (
           attestation_id, chain_id, schema_uid, attestation_uid, revocation_reason
         ) VALUES (
           '${testnetAttId}', 3939, '0x' || repeat('a', 64), '0x' || repeat('b', 64), 'regulatory_revoked'
         )`
      ),
    /uq_rate_product_attestation_outbox_inflight_chain_uid|duplicate key/,
    'duplicate in-flight outbox job on the same (chain_id, attestation_uid) must fail'
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT status FROM rate.product_attestation_revocation_outbox WHERE attestation_id = '${attId}'`
    ),
    'pending'
  );
  // Exercise outbox BEFORE UPDATE trigger (pending -> processing -> completed + immutability guards)
  asRole(
    'service_role',
    `UPDATE rate.product_attestation_revocation_outbox
     SET status = 'processing', attempt_count = attempt_count + 1
     WHERE attestation_id = '${attId}'`
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT status || ':' || attempt_count::text FROM rate.product_attestation_revocation_outbox WHERE attestation_id = '${attId}'`
    ),
    'processing:1'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_attestation_revocation_outbox
         SET attestation_uid = '0x' || repeat('f', 64)
         WHERE attestation_id = '${attId}'`
      ),
    /Immutable target columns/,
    'outbox target columns must be immutable after insert'
  );
  asRole(
    'service_role',
    `UPDATE rate.product_attestation_revocation_outbox
     SET status = 'completed',
         revocation_tx_hash = '0x' || repeat('e', 64),
         processed_at = now()
     WHERE attestation_id = '${attId}'`
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_attestation_revocation_outbox
         SET status = 'pending'
         WHERE attestation_id = '${attId}'`
      ),
    /Completed revocation outbox job/,
    'completed outbox row must not change status'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_attestation_revocation_outbox
         SET revocation_tx_hash = '0x' || repeat('9', 64)
         WHERE attestation_id = '${attId}'`
      ),
    /revocation_tx_hash on rate\.product_attestation_revocation_outbox cannot be modified once set/,
    'outbox revocation_tx_hash must be immutable once set'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_attestations
         SET expires_at = now() + interval '365 days'
         WHERE id = '${attId}'`
      ),
    /Immutable attestation proof columns/,
    'expires_at must be immutable after insert'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_attestations
         SET status = 'regulatory_revoked', revocation_reason = 'regulatory_revoked'
         WHERE id = '${attId}'`
      ),
    /product_attestations_revocation_state_check/,
    'revoked status must require revoked_at IS NOT NULL'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_attestations
         SET status = 'superseded',
             revocation_reason = 'superseded',
             revoked_at = now(),
             superseded_by_uid = '0x' || repeat('7', 64)
         WHERE id = '${attId}'`
      ),
    /superseded_by_uid .* must reference an existing attestation/,
    'superseded_by_uid must reference an existing attestation on the same chain and schema'
  );
  // Cross-product superseded_by_uid must also be rejected on UPDATE.
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_attestations
         SET status = 'superseded',
             revocation_reason = 'superseded',
             revoked_at = now(),
             superseded_by_uid = '0x' || repeat('4', 64)
         WHERE id = '${attId}'`
      ),
    /superseded_by_uid .* must reference an existing attestation/,
    'cross-product superseded_by_uid must be rejected on UPDATE'
  );
  asRole(
    'service_role',
    `UPDATE rate.product_attestations
     SET status = 'regulatory_revoked', revocation_reason = 'regulatory_revoked', revoked_at = now()
     WHERE id = '${attId}'`
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_attestations
         SET status = 'active', revocation_reason = NULL, revoked_at = NULL
         WHERE id = '${attId}'`
      ),
    /Terminal revocation status/,
    'revoked attestation must not transition back to active'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_attestations
         SET revoked_at = now() + interval '1 hour'
         WHERE id = '${attId}'`
      ),
    /revoked_at on rate\.product_attestations cannot be modified once set/,
    'revoked_at must be immutable once set'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `DELETE FROM rate.product_attestations WHERE id = '${attId}'`
      ),
    /immutable audit proofs and cannot be deleted|product_attestation_outbox_attestation_fk|violates foreign key/,
    'revoked attestation must remain non-deletable'
  );

  // Product Origin Profiles sidecar table (20270120570000, DOS/Rate#4418 / DOS/DOS.Me#3059):
  // public read-only SELECT for anon/authenticated, zero writes, zero access
  // for authenticator/rate_worker, strict ISO-2 & fail-closed row-level CHECKs,
  // guard trigger enforcing ISO-2 array elements, distinctness, and created_at immutability.
  for (const role of ['authenticator', 'rate_worker']) {
    assert.throws(
      () =>
        asRole(role, 'SELECT master_product_id FROM rate.product_origin_profiles'),
      /permission denied/,
      `${role} must not read rate.product_origin_profiles`
    );
  }
  for (const role of ['anon', 'authenticated']) {
    assert.equal(
      asRole(role, 'SELECT count(*) FROM rate.product_origin_profiles'),
      '0'
    );
    assert.throws(
      () =>
        asRole(
          role,
          `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status)
           VALUES ('55555555-5555-4555-8555-555555554334', 'VN', 'resolved')`
        ),
      /permission denied/,
      `${role} must not write rate.product_origin_profiles`
    );
  }
  sql(`
    INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, status)
    VALUES
      ('66666666-6666-4666-8666-666666664418', 'Meiji', 'Step 800g', 'meiji_step_800g_4418', 'Sua bot Meiji Step 800g', 'meiji-step-800g-4418', 'published'),
      ('77777777-7777-4777-8777-777777774418', 'Aptamil', 'Profutura 800g', 'aptamil_profutura_800g_4418', 'Sua bot Aptamil Profutura 800g', 'aptamil-profutura-800g-4418', 'published'),
      ('88888888-8888-4888-8888-888888884418', 'UnknownOrigin', 'Test SKU', 'unknown_origin_test_4418', 'Unknown Origin Test', 'unknown-origin-test-4418', 'published')
    ON CONFLICT (id) DO NOTHING;
  `);
  // Valid resolved, conflicted, and unknown rows
  asRole(
    'service_role',
    `INSERT INTO rate.product_origin_profiles (
       master_product_id, country_of_origin, origin_status, conflicting_countries,
       provenance, source_url, source_listing_count
     ) VALUES
       ('66666666-6666-4666-8666-666666664418', 'JP', 'resolved', NULL, 'open_catalog', 'https://rate.vn/products/meiji-step-800g', 3),
       ('77777777-7777-4777-8777-777777774418', NULL, 'conflicted', ARRAY['DE', 'NZ'], 'open_catalog', NULL, 2),
       ('88888888-8888-4888-8888-888888884418', NULL, 'unknown', NULL, 'open_catalog', NULL, 0)`
  );
  assert.equal(
    asRole(
      'anon',
      `SELECT country_of_origin || ':' || origin_status || ':' || source_listing_count::text
       FROM rate.product_origin_profiles
       WHERE master_product_id = '66666666-6666-4666-8666-666666664418'`
    ),
    'JP:resolved:3'
  );
  assert.equal(
    asRole(
      'authenticated',
      `SELECT origin_status || ':' || array_to_string(conflicting_countries, ',')
       FROM rate.product_origin_profiles
       WHERE master_product_id = '77777777-7777-4777-8777-777777774418'`
    ),
    'conflicted:DE,NZ'
  );
  // Fail-closed row-level CHECK constraints
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status)
         VALUES ('55555555-5555-4555-8555-555555554334', NULL, 'resolved')`
      ),
    /product_origin_profiles_resolved_country_check/,
    'resolved status must require non-null country_of_origin'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, conflicting_countries)
         VALUES ('55555555-5555-4555-8555-555555554334', 'VN', 'conflicted', ARRAY['CN', 'VN'])`
      ),
    /product_origin_profiles_resolved_country_check/,
    'conflicted status must require country_of_origin IS NULL'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status)
         VALUES ('55555555-5555-4555-8555-555555554334', 'VN', 'unknown')`
      ),
    /product_origin_profiles_resolved_country_check/,
    'unknown status must require country_of_origin IS NULL'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, conflicting_countries)
         VALUES ('55555555-5555-4555-8555-555555554334', NULL, 'conflicted', NULL)`
      ),
    /product_origin_profiles_conflicted_requires_countries_check/,
    'conflicted status must require non-null conflicting_countries'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, conflicting_countries)
         VALUES ('55555555-5555-4555-8555-555555554334', NULL, 'conflicted', ARRAY['VN'])`
      ),
    /product_origin_profiles_conflicting_countries_check|product_origin_profiles_conflicted_requires_countries_check/,
    'conflicted status must require at least 2 conflicting countries'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, conflicting_countries)
         VALUES ('55555555-5555-4555-8555-555555554334', 'VN', 'resolved', ARRAY['CN', 'VN'])`
      ),
    /product_origin_profiles_non_conflicted_null_countries_check/,
    'resolved status must require conflicting_countries IS NULL'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, conflicting_countries)
         VALUES ('55555555-5555-4555-8555-555555554334', NULL, 'conflicted', ARRAY['CN', NULL])`
      ),
    /product_origin_profiles_conflicting_countries_check|uppercase ISO-2 code/,
    'conflicting_countries must reject NULL array elements'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status)
         VALUES ('55555555-5555-4555-8555-555555554334', 'vn', 'resolved')`
      ),
    /product_origin_profiles_country_of_origin_check/,
    'country_of_origin must enforce uppercase ISO-2 regex'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, conflicting_countries)
         VALUES ('55555555-5555-4555-8555-555555554334', NULL, 'conflicted', ARRAY['cn', 'VN'])`
      ),
    /uppercase ISO-2 code/,
    'conflicting_countries elements must enforce uppercase ISO-2 regex'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, conflicting_countries)
         VALUES ('55555555-5555-4555-8555-555555554334', NULL, 'conflicted', ARRAY['VN', 'VN'])`
      ),
    /must not contain duplicate country codes/,
    'conflicting_countries must reject duplicate ISO-2 entries'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, source_url)
         VALUES ('55555555-5555-4555-8555-555555554334', 'VN', 'resolved', 'javascript:alert(1)')`
      ),
    /product_origin_profiles_source_url_check/,
    'source_url must enforce http(s):// scheme'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, source_listing_count)
         VALUES ('55555555-5555-4555-8555-555555554334', 'VN', 'resolved', -1)`
      ),
    /product_origin_profiles_source_listing_count_check/,
    'source_listing_count must reject negative numbers'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, conflicting_countries)
         VALUES ('55555555-5555-4555-8555-555555554334', NULL, 'conflicted', ARRAY[['CN','VN'],['JP','KR']])`
      ),
    /product_origin_profiles_conflicting_countries_check|uppercase ISO-2 code/,
    'conflicting_countries must reject multi-dimensional arrays'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.product_origin_profiles (master_product_id, country_of_origin, origin_status, conflicting_countries)
         VALUES ('55555555-5555-4555-8555-555555554334', NULL, 'unknown', ARRAY['CN', 'VN'])`
      ),
    /product_origin_profiles_non_conflicted_null_countries_check/,
    'unknown origin_status must reject non-null conflicting_countries'
  );
  // Guard trigger preserves created_at, refreshes updated_at, and validates conflicting_countries on UPDATE
  const createdBefore = asRole(
    'service_role',
    `SELECT created_at::text FROM rate.product_origin_profiles WHERE master_product_id = '66666666-6666-4666-8666-666666664418'`
  );
  asRole(
    'service_role',
    `UPDATE rate.product_origin_profiles
     SET provenance = 'brand_official',
         created_at = '2000-01-01T00:00:00Z'::timestamptz,
         updated_at = '2020-01-01T00:00:00Z'::timestamptz,
         verified_at = now()
     WHERE master_product_id = '66666666-6666-4666-8666-666666664418'`
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT created_at::text FROM rate.product_origin_profiles WHERE master_product_id = '66666666-6666-4666-8666-666666664418'`
    ),
    createdBefore,
    'trg_product_origin_profiles_guard must preserve created_at on UPDATE'
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT (updated_at > '2020-01-01T00:00:00Z'::timestamptz)::text
       FROM rate.product_origin_profiles
       WHERE master_product_id = '66666666-6666-4666-8666-666666664418'`
    ),
    'true',
    'trg_product_origin_profiles_guard must refresh updated_at on UPDATE'
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `UPDATE rate.product_origin_profiles
         SET conflicting_countries = ARRAY['cn', 'VN']
         WHERE master_product_id = '77777777-7777-4777-8777-777777774418'`
      ),
    /uppercase ISO-2 code/,
    'trg_product_origin_profiles_guard must reject invalid conflicting_countries on UPDATE'
  );
  // Deleting master_products cascades to product_origin_profiles
  asRole(
    'service_role',
    `DELETE FROM rate.master_products WHERE id = '88888888-8888-4888-8888-888888884418'`
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT count(*) FROM rate.product_origin_profiles WHERE master_product_id = '88888888-8888-4888-8888-888888884418'`
    ),
    '0',
    'deleting rate.master_products must cascade to rate.product_origin_profiles'
  );

  console.log(
    `Rate migration replay passed: ${migrations.length} migrations applied twice on PostgreSQL 17, catalog/queue/vote RPCs exercised`
  );
} finally {
  removeContainer();
}
