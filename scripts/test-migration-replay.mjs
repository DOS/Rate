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
        asRole(
          role,
          'SELECT master_product_id FROM rate.product_origin_profiles'
        ),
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
  // DOS/Rate#4426 (DOS/DOS.Me#3059): omitting origin_status defaults fail-closed to 'unknown'
  sql(`
    INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, status)
    VALUES ('99999999-9999-4999-8999-999999994426', 'DefaultOrigin', 'Default SKU', 'default_origin_sku_4426', 'Default Origin SKU', 'default-origin-sku-4426', 'published')
    ON CONFLICT (id) DO NOTHING;
  `);
  asRole(
    'service_role',
    `INSERT INTO rate.product_origin_profiles (master_product_id)
     VALUES ('99999999-9999-4999-8999-999999994426')`
  );
  assert.equal(
    asRole(
      'anon',
      `SELECT origin_status || ':' || coalesce(country_of_origin, 'NULL') || ':' || provenance
       FROM rate.product_origin_profiles
       WHERE master_product_id = '99999999-9999-4999-8999-999999994426'`
    ),
    'unknown:NULL:open_catalog',
    'rate.product_origin_profiles.origin_status must default to unknown'
  );

  // Standalone Rate.vn onboarding emails (20270120580000, DOS/Rate#4426 / DOS/DOS.Me#3065):
  // strict auth.uid() read-only RLS, zero anon/authenticator/rate_worker access,
  // atomic claim_onboarding_email idempotency + unsubscribe skip + failed 15m
  // cooldown/nonce rotation/3-attempt cap, and complete_onboarding_email nonce
  // enforcement + status allowlist.
  const asAuthUser = (userId, query, claimsExtra = {}) => {
    const claims = JSON.stringify({ sub: userId, ...claimsExtra }).replace(
      /'/g,
      "''"
    );
    return sql(
      `DO $$ BEGIN PERFORM set_config('request.jwt.claims', '${claims}', false); END $$; SET ROLE authenticated; ${query}; RESET ROLE;`
    );
  };

  for (const role of ['anon', 'authenticator', 'rate_worker']) {
    for (const tbl of [
      'rate.user_onboarding_emails',
      'rate.user_email_preferences',
    ]) {
      assert.throws(
        () => asRole(role, `SELECT count(*) FROM ${tbl}`),
        /permission denied/,
        `${role} must not read ${tbl}`
      );
    }
  }
  for (const role of ['anon', 'authenticator', 'rate_worker', 'service_role']) {
    assert.throws(
      () => asRole(role, `SELECT * FROM rate.claim_onboarding_email('vi')`),
      /permission denied/,
      `${role} must not execute rate.claim_onboarding_email`
    );
    assert.throws(
      () =>
        asRole(
          role,
          `SELECT rate.complete_onboarding_email('00000000-0000-4000-8000-000000000001'::uuid, 'sent', 'msg', NULL)`
        ),
      /permission denied/,
      `${role} must not execute rate.complete_onboarding_email`
    );
  }

  const onboardingUsers = {
    a: '11111111-1111-4111-8111-111111114426',
    b: '22222222-2222-4222-8222-222222224426',
    c: '33333333-3333-4333-8333-333333334426',
    d: '44444444-4444-4444-8444-444444444426',
    e: '55555555-5555-4555-8555-555555554426',
    f: '66666666-6666-4666-8666-666666664426',
    g: '77777777-7777-4777-8777-777777774426',
  };
  sql(`
    INSERT INTO auth.users (id)
    VALUES
      ('${onboardingUsers.a}'),
      ('${onboardingUsers.b}'),
      ('${onboardingUsers.c}'),
      ('${onboardingUsers.d}'),
      ('${onboardingUsers.e}'),
      ('${onboardingUsers.f}'),
      ('${onboardingUsers.g}')
    ON CONFLICT (id) DO NOTHING;
  `);

  // Direct table writes and claim_nonce reads are denied to authenticated.
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `SELECT claim_nonce FROM rate.user_onboarding_emails`
      ),
    /permission denied/,
    'authenticated must not select claim_nonce from rate.user_onboarding_emails'
  );
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `SELECT * FROM rate.user_onboarding_emails`
      ),
    /permission denied/,
    'authenticated must not run table-wide SELECT * on rate.user_onboarding_emails'
  );
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `INSERT INTO rate.user_onboarding_emails (user_id, locale, status)
         VALUES ('${onboardingUsers.a}', 'vi', 'pending')`
      ),
    /permission denied/,
    'authenticated must not directly insert into rate.user_onboarding_emails'
  );
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `UPDATE rate.user_onboarding_emails SET status = 'sent' WHERE user_id = '${onboardingUsers.a}'`
      ),
    /permission denied/,
    'authenticated must not directly update rate.user_onboarding_emails'
  );
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `DELETE FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.a}'`
      ),
    /permission denied/,
    'authenticated must not directly delete from rate.user_onboarding_emails'
  );
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `INSERT INTO rate.user_email_preferences (user_id, marketing_unsubscribed_at)
         VALUES ('${onboardingUsers.a}', now())`
      ),
    /permission denied/,
    'authenticated must not directly insert into rate.user_email_preferences'
  );
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `UPDATE rate.user_email_preferences SET marketing_unsubscribed_at = NULL WHERE user_id = '${onboardingUsers.a}'`
      ),
    /permission denied/,
    'authenticated must not directly update rate.user_email_preferences'
  );
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `DELETE FROM rate.user_email_preferences WHERE user_id = '${onboardingUsers.a}'`
      ),
    /permission denied/,
    'authenticated must not directly delete from rate.user_email_preferences'
  );

  // Unauthenticated (NULL auth.uid()) and anonymous JWTs are rejected by both RPCs.
  assert.throws(
    () =>
      asRole(
        'authenticated',
        `SELECT * FROM rate.claim_onboarding_email('vi')`
      ),
    /Authentication required/,
    'claim_onboarding_email must reject NULL auth.uid()'
  );
  assert.throws(
    () =>
      asRole(
        'authenticated',
        `SELECT rate.complete_onboarding_email('00000000-0000-4000-8000-000000000001'::uuid, 'sent', 'msg', NULL)`
      ),
    /Authentication required/,
    'complete_onboarding_email must reject NULL auth.uid()'
  );
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `SELECT * FROM rate.claim_onboarding_email('vi')`,
        { is_anonymous: true }
      ),
    /Authentication required/,
    'claim_onboarding_email must reject anonymous JWTs'
  );
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `SELECT rate.complete_onboarding_email('00000000-0000-4000-8000-000000000001'::uuid, 'sent', 'msg', NULL)`,
        { is_anonymous: true }
      ),
    /Authentication required/,
    'complete_onboarding_email must reject anonymous JWTs'
  );

  // User A: first claim succeeds with normalized locale, duplicate pending claim
  // never reclaims and never leaks claim_nonce, even after 24h.
  const claimA1 = asAuthUser(
    onboardingUsers.a,
    `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
     FROM rate.claim_onboarding_email(' EN ')`
  ).split('|');
  assert.equal(claimA1[0], 'true', 'first claim for user A must succeed');
  assert.match(
    claimA1[1],
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    'first claim must return a UUID claim_nonce'
  );
  assert.equal(claimA1[2], 'pending');
  assert.equal(claimA1[3], '1');
  const nonceA1 = claimA1[1];
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT locale || ':' || status FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.a}'`
    ),
    'en:pending',
    'user A can read own onboarding row via RLS and locale is normalized'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.b,
      `SELECT count(*) FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.a}'`
    ),
    '0',
    'RLS must isolate user B from reading user A onboarding row'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('vi')`
    ),
    'false|NULL|pending|1',
    'duplicate claim while pending must not reclaim or expose claim_nonce'
  );
  asRole(
    'service_role',
    `UPDATE rate.user_onboarding_emails
     SET updated_at = now() - interval '24 hours'
     WHERE user_id = '${onboardingUsers.a}'`
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('vi')`
    ),
    'false|NULL|pending|1',
    'pending row must never be reclaimed even after 24 hours'
  );

  // complete_onboarding_email rejects invalid status allowlist and NULL nonce.
  for (const badStatus of [`'pending'`, `'skipped'`, `'invalid'`, 'NULL']) {
    assert.throws(
      () =>
        asAuthUser(
          onboardingUsers.a,
          `SELECT rate.complete_onboarding_email('${nonceA1}'::uuid, ${badStatus}, NULL, NULL)`
        ),
      /p_status must be one of sent, failed, unknown/,
      `complete_onboarding_email must reject status ${badStatus}`
    );
  }
  assert.throws(
    () =>
      asAuthUser(
        onboardingUsers.a,
        `SELECT rate.complete_onboarding_email(NULL::uuid, 'sent', '<m1>', NULL)`
      ),
    /p_claim_nonce is required/,
    'complete_onboarding_email must reject NULL claim_nonce'
  );

  // Complete user A as sent, then verify sent is terminal and never reclaimed.
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT rate.complete_onboarding_email('${nonceA1}'::uuid, 'sent', '  <msg-a1@brevo>  ', 'IGNORED')`
    ),
    't',
    'complete_onboarding_email must succeed for matching pending nonce'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT status || '|' || coalesce(provider_message_id, 'NULL') || '|' || coalesce(last_error_code, 'NULL') || '|' || (sent_at IS NOT NULL)::text
       FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.a}'`
    ),
    'sent|<msg-a1@brevo>|NULL|true',
    'sent completion must record provider_message_id, sent_at, and clear last_error_code'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT rate.complete_onboarding_email('${nonceA1}'::uuid, 'failed', NULL, 'HTTP_400')`
    ),
    'f',
    'complete_onboarding_email must not overwrite already sent row'
  );
  asRole(
    'service_role',
    `UPDATE rate.user_onboarding_emails
     SET updated_at = now() - interval '24 hours'
     WHERE user_id = '${onboardingUsers.a}'`
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('vi')`
    ),
    'false|NULL|sent|1',
    'sent row must never be reclaimed'
  );
  // Unsubscribing AFTER already sent must preserve 'sent' in DB and return status = 'sent'.
  asRole(
    'service_role',
    `INSERT INTO rate.user_email_preferences (user_id, marketing_unsubscribed_at)
     VALUES ('${onboardingUsers.a}', now())
     ON CONFLICT (user_id) DO UPDATE SET marketing_unsubscribed_at = EXCLUDED.marketing_unsubscribed_at`
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('vi')`
    ),
    'false|NULL|sent|1',
    'unsubscribed user with existing sent row must still report status = sent'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT status || '|' || (sent_at IS NOT NULL)::text
       FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.a}'`
    ),
    'sent|true',
    'unsubscribing after sent must not overwrite stored sent status or sent_at'
  );

  // User B: unknown locale normalizes to 'vi'; status = 'unknown' is never reclaimed.
  const claimB1 = asAuthUser(
    onboardingUsers.b,
    `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
     FROM rate.claim_onboarding_email('fr')`
  ).split('|');
  assert.equal(claimB1[0], 'true');
  const nonceB1 = claimB1[1];
  assert.equal(
    asAuthUser(
      onboardingUsers.b,
      `SELECT locale FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.b}'`
    ),
    'vi',
    'unsupported locale must fall back to vi'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.b,
      `SELECT rate.complete_onboarding_email('${nonceB1}'::uuid, 'unknown', '<ignored>', 'TIMEOUT')`
    ),
    't'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.b,
      `SELECT status || '|' || coalesce(provider_message_id, 'NULL') || '|' || coalesce(last_error_code, 'NULL') || '|' || (sent_at IS NULL)::text
       FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.b}'`
    ),
    'unknown|NULL|TIMEOUT|true'
  );
  asRole(
    'service_role',
    `UPDATE rate.user_onboarding_emails
     SET updated_at = now() - interval '24 hours'
     WHERE user_id = '${onboardingUsers.b}'`
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.b,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('en')`
    ),
    'false|NULL|unknown|1',
    'unknown row must never be reclaimed even after 24 hours'
  );

  // User C: failed reclaim requires 15m cooldown, rotates claim_nonce atomically,
  // rejects stale nonces and cross-user completions, and caps attempts at 3.
  const claimC1 = asAuthUser(
    onboardingUsers.c,
    `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
     FROM rate.claim_onboarding_email('vi')`
  ).split('|');
  assert.equal(claimC1[0], 'true');
  const nonceC1 = claimC1[1];
  assert.equal(
    asAuthUser(
      onboardingUsers.c,
      `SELECT rate.complete_onboarding_email('${nonceC1}'::uuid, 'failed', NULL, 'HTTP_429')`
    ),
    't'
  );
  // Before 15m cooldown (0m and 14m): must not reclaim.
  assert.equal(
    asAuthUser(
      onboardingUsers.c,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('vi')`
    ),
    'false|NULL|failed|1',
    'failed row must not be reclaimed immediately'
  );
  asRole(
    'service_role',
    `UPDATE rate.user_onboarding_emails
     SET updated_at = now() - interval '14 minutes'
     WHERE user_id = '${onboardingUsers.c}'`
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.c,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('vi')`
    ),
    'false|NULL|failed|1',
    'failed row must not be reclaimed before 15 minutes'
  );
  // At >= 15m cooldown: reclaim rotates claim_nonce and increments attempt_count to 2.
  asRole(
    'service_role',
    `UPDATE rate.user_onboarding_emails
     SET updated_at = now() - interval '15 minutes'
     WHERE user_id = '${onboardingUsers.c}'`
  );
  const claimC2 = asAuthUser(
    onboardingUsers.c,
    `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
     FROM rate.claim_onboarding_email('cs')`
  ).split('|');
  assert.equal(
    claimC2[0],
    'true',
    'failed row must reclaim after 15m cooldown'
  );
  const nonceC2 = claimC2[1];
  assert.notEqual(
    nonceC2,
    nonceC1,
    'reclaim must rotate claim_nonce atomically'
  );
  assert.equal(claimC2[2], 'pending');
  assert.equal(claimC2[3], '2');
  // Stale nonceC1 and cross-user nonceC2 completions are rejected.
  assert.equal(
    asAuthUser(
      onboardingUsers.c,
      `SELECT rate.complete_onboarding_email('${nonceC1}'::uuid, 'sent', '<stale>', NULL)`
    ),
    'f',
    'stale claim_nonce from attempt 1 must not complete attempt 2'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT rate.complete_onboarding_email('${nonceC2}'::uuid, 'sent', '<hijack>', NULL)`
    ),
    'f',
    'another user must not complete user C pending claim even with matching nonce'
  );
  // Complete attempt 2 as failed, wait >= 15m, reclaim attempt 3, fail attempt 3, verify cap at 3.
  assert.equal(
    asAuthUser(
      onboardingUsers.c,
      `SELECT rate.complete_onboarding_email('${nonceC2}'::uuid, 'failed', NULL, 'HTTP_400')`
    ),
    't'
  );
  asRole(
    'service_role',
    `UPDATE rate.user_onboarding_emails
     SET updated_at = now() - interval '16 minutes'
     WHERE user_id = '${onboardingUsers.c}'`
  );
  const claimC3 = asAuthUser(
    onboardingUsers.c,
    `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
     FROM rate.claim_onboarding_email('cs')`
  ).split('|');
  assert.equal(
    claimC3[0],
    'true',
    'third attempt must reclaim after 15m cooldown'
  );
  const nonceC3 = claimC3[1];
  assert.notEqual(nonceC3, nonceC2, 'third attempt must rotate claim_nonce');
  assert.equal(claimC3[3], '3');
  assert.equal(
    asAuthUser(
      onboardingUsers.c,
      `SELECT rate.complete_onboarding_email('${nonceC3}'::uuid, 'failed', NULL, 'HTTP_429')`
    ),
    't'
  );
  asRole(
    'service_role',
    `UPDATE rate.user_onboarding_emails
     SET updated_at = now() - interval '24 hours'
     WHERE user_id = '${onboardingUsers.c}'`
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.c,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('cs')`
    ),
    'false|NULL|failed|3',
    'failed row at attempt_count = 3 must never be reclaimed again'
  );

  // User D: marketing_unsubscribed_at IS NOT NULL before claim -> records 'skipped'
  // and returns claimed = false, status = 'skipped'; skipped is never reclaimed.
  asRole(
    'service_role',
    `INSERT INTO rate.user_email_preferences (user_id, marketing_unsubscribed_at)
     VALUES ('${onboardingUsers.d}', now())`
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.d,
      `SELECT (marketing_unsubscribed_at IS NOT NULL)::text FROM rate.user_email_preferences WHERE user_id = '${onboardingUsers.d}'`
    ),
    'true',
    'user D can read own email preferences via RLS'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.a,
      `SELECT count(*) FROM rate.user_email_preferences WHERE user_id = '${onboardingUsers.d}'`
    ),
    '0',
    'RLS must isolate user A from reading user D email preferences'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.d,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('cs')`
    ),
    'false|NULL|skipped|1',
    'unsubscribed user must get claimed = false, status = skipped'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.d,
      `SELECT status || ':' || locale FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.d}'`
    ),
    'skipped:cs',
    'unsubscribed user must have skipped row recorded in rate.user_onboarding_emails'
  );
  asRole(
    'service_role',
    `UPDATE rate.user_email_preferences
     SET marketing_unsubscribed_at = NULL
     WHERE user_id = '${onboardingUsers.d}'`
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.d,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('vi')`
    ),
    'false|NULL|skipped|1',
    'skipped row must never be reclaimed even if preference is later cleared'
  );

  // User E: failed attempt followed by RFC 8058 unsubscribe transitions failed -> skipped.
  const claimE1 = asAuthUser(
    onboardingUsers.e,
    `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
     FROM rate.claim_onboarding_email('vi')`
  ).split('|');
  assert.equal(claimE1[0], 'true');
  assert.equal(
    asAuthUser(
      onboardingUsers.e,
      `SELECT rate.complete_onboarding_email('${claimE1[1]}'::uuid, 'failed', NULL, 'HTTP_429')`
    ),
    't'
  );
  asRole(
    'service_role',
    `UPDATE rate.user_onboarding_emails
     SET updated_at = now() - interval '20 minutes'
     WHERE user_id = '${onboardingUsers.e}';
     INSERT INTO rate.user_email_preferences (user_id, marketing_unsubscribed_at)
     VALUES ('${onboardingUsers.e}', now());`
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.e,
      `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
       FROM rate.claim_onboarding_email('vi')`
    ),
    'false|NULL|skipped|1',
    'unsubscribing after failed attempt must transition to skipped instead of reclaiming'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.e,
      `SELECT status FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.e}'`
    ),
    'skipped'
  );

  // User F & G: default-arg claim_onboarding_email(), NULL locale fallback,
  // overlong provider_message_id/last_error_code truncation, and whitespace -> NULL.
  const claimF = asAuthUser(
    onboardingUsers.f,
    `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
     FROM rate.claim_onboarding_email()`
  ).split('|');
  assert.equal(claimF[0], 'true');
  assert.equal(
    asAuthUser(
      onboardingUsers.f,
      `SELECT locale FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.f}'`
    ),
    'vi',
    'default-arg claim_onboarding_email() must default locale to vi'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.f,
      `SELECT rate.complete_onboarding_email('${claimF[1]}'::uuid, 'sent', repeat('m', 300), NULL)`
    ),
    't',
    'overlong provider_message_id must truncate cleanly to 255 chars'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.f,
      `SELECT char_length(provider_message_id)::text FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.f}'`
    ),
    '255'
  );
  const claimG = asAuthUser(
    onboardingUsers.g,
    `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
     FROM rate.claim_onboarding_email(NULL)`
  ).split('|');
  assert.equal(claimG[0], 'true');
  assert.equal(
    asAuthUser(
      onboardingUsers.g,
      `SELECT locale FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.g}'`
    ),
    'vi',
    'NULL p_locale must fall back to vi'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.g,
      `SELECT rate.complete_onboarding_email('${claimG[1]}'::uuid, 'failed', NULL, repeat('E', 100))`
    ),
    't',
    'overlong last_error_code must truncate cleanly to 64 chars'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.g,
      `SELECT char_length(last_error_code)::text FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.g}'`
    ),
    '64'
  );
  asRole(
    'service_role',
    `UPDATE rate.user_onboarding_emails
     SET updated_at = now() - interval '20 minutes'
     WHERE user_id = '${onboardingUsers.g}'`
  );
  const claimG2 = asAuthUser(
    onboardingUsers.g,
    `SELECT claimed || '|' || coalesce(claim_nonce::text, 'NULL') || '|' || status || '|' || attempt_count::text
     FROM rate.claim_onboarding_email('vi')`
  ).split('|');
  assert.equal(claimG2[0], 'true');
  assert.equal(
    asAuthUser(
      onboardingUsers.g,
      `SELECT rate.complete_onboarding_email('${claimG2[1]}'::uuid, 'unknown', NULL, '   ')`
    ),
    't',
    'whitespace-only last_error_code must normalize to NULL'
  );
  assert.equal(
    asAuthUser(
      onboardingUsers.g,
      `SELECT (last_error_code IS NULL)::text FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.g}'`
    ),
    'true'
  );

  // Deleting an auth.users row cascades cleanly to both onboarding tables.
  sql(`DELETE FROM auth.users WHERE id = '${onboardingUsers.e}'`);
  assert.equal(
    asRole(
      'service_role',
      `SELECT (SELECT count(*) FROM rate.user_onboarding_emails WHERE user_id = '${onboardingUsers.e}')
              + (SELECT count(*) FROM rate.user_email_preferences WHERE user_id = '${onboardingUsers.e}')`
    ),
    '0',
    'deleting auth.users must cascade to user_onboarding_emails and user_email_preferences'
  );

  // Email preferences RPC (20270120590000, DOS/Rate#4461):
  // SECURITY DEFINER rate.set_email_preferences(boolean) enforces strict auth.uid(),
  // rejects anon/authenticator/rate_worker/service_role/anonymous JWT/NULL input,
  // toggles marketing_unsubscribed_at cleanly while keeping table writes revoked
  // for authenticated and isolating rows across users via RLS.
  for (const role of ['anon', 'authenticator', 'rate_worker', 'service_role']) {
    assert.throws(
      () => asRole(role, `SELECT * FROM rate.set_email_preferences(false)`),
      /permission denied/,
      `${role} must not execute rate.set_email_preferences`
    );
  }

  const emailPrefUsers = {
    a: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa4461',
    b: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb4461',
  };
  sql(`
    INSERT INTO auth.users (id)
    VALUES
      ('${emailPrefUsers.a}'),
      ('${emailPrefUsers.b}')
    ON CONFLICT (id) DO NOTHING;
  `);

  // Unauthenticated (NULL auth.uid()) and anonymous JWTs fail with ERRCODE 42501.
  assert.throws(
    () =>
      asRole(
        'authenticated',
        `SELECT * FROM rate.set_email_preferences(false)`
      ),
    /authentication required/,
    'set_email_preferences must reject NULL auth.uid()'
  );
  asRole(
    'authenticated',
    `DO $$ BEGIN
       PERFORM * FROM rate.set_email_preferences(false);
       RAISE EXCEPTION 'expected SQLSTATE 42501';
     EXCEPTION WHEN insufficient_privilege THEN
       NULL;
     END $$`
  );
  assert.throws(
    () =>
      asAuthUser(
        emailPrefUsers.a,
        `SELECT * FROM rate.set_email_preferences(false)`,
        { is_anonymous: true }
      ),
    /authentication required/,
    'set_email_preferences must reject anonymous JWTs'
  );

  // NULL p_marketing_opt_in fails with ERRCODE 22004.
  assert.throws(
    () =>
      asAuthUser(
        emailPrefUsers.a,
        `SELECT * FROM rate.set_email_preferences(NULL)`
      ),
    /p_marketing_opt_in must not be null/,
    'set_email_preferences must reject NULL p_marketing_opt_in'
  );
  asAuthUser(
    emailPrefUsers.a,
    `DO $$ BEGIN
       PERFORM * FROM rate.set_email_preferences(NULL);
       RAISE EXCEPTION 'expected SQLSTATE 22004';
     EXCEPTION WHEN null_value_not_allowed THEN
       NULL;
     END $$`
  );

  // User A opts out (false): creates row with non-null marketing_unsubscribed_at.
  assert.equal(
    asAuthUser(
      emailPrefUsers.a,
      `SELECT marketing_opt_in::text
              || '|' || (marketing_unsubscribed_at IS NOT NULL)::text
              || '|' || (updated_at IS NOT NULL)::text
              || '|' || (marketing_unsubscribed_at = updated_at)::text
       FROM rate.set_email_preferences(false)`
    ),
    'false|true|true|true',
    'set_email_preferences(false) must set marketing_unsubscribed_at and return marketing_opt_in = false'
  );
  const userAFirstUnsubAt = asAuthUser(
    emailPrefUsers.a,
    `SELECT marketing_unsubscribed_at::text
     FROM rate.user_email_preferences
     WHERE user_id = '${emailPrefUsers.a}'`
  );
  assert.ok(
    userAFirstUnsubAt.length > 0,
    'user A stored row must reflect marketing_unsubscribed_at IS NOT NULL'
  );
  // Repeating set_email_preferences(false) preserves the original unsubscribe timestamp.
  asRole(
    'service_role',
    `UPDATE rate.user_email_preferences
     SET marketing_unsubscribed_at = now() - interval '1 hour',
         updated_at = now() - interval '1 hour'
     WHERE user_id = '${emailPrefUsers.a}'`
  );
  const userABackdatedUnsubAt = asAuthUser(
    emailPrefUsers.a,
    `SELECT marketing_unsubscribed_at::text
     FROM rate.user_email_preferences
     WHERE user_id = '${emailPrefUsers.a}'`
  );
  assert.equal(
    asAuthUser(
      emailPrefUsers.a,
      `SELECT marketing_opt_in::text || '|' || marketing_unsubscribed_at::text
       FROM rate.set_email_preferences(false)`
    ),
    `false|${userABackdatedUnsubAt}`,
    'repeated set_email_preferences(false) must preserve the original marketing_unsubscribed_at timestamp'
  );

  // User B opts in (true) without affecting user A's opt-out row.
  assert.equal(
    asAuthUser(
      emailPrefUsers.b,
      `SELECT marketing_opt_in::text
              || '|' || (marketing_unsubscribed_at IS NULL)::text
              || '|' || (updated_at IS NOT NULL)::text
       FROM rate.set_email_preferences(true)`
    ),
    'true|true|true',
    'first-time set_email_preferences(true) must insert opted-in row'
  );
  assert.equal(
    asAuthUser(
      emailPrefUsers.a,
      `SELECT (marketing_unsubscribed_at IS NOT NULL)::text
       FROM rate.user_email_preferences
       WHERE user_id = '${emailPrefUsers.a}'`
    ),
    'true',
    'user B calling set_email_preferences(true) must not alter user A preference'
  );
  assert.equal(
    asAuthUser(
      emailPrefUsers.a,
      `SELECT count(*) FROM rate.user_email_preferences WHERE user_id = '${emailPrefUsers.b}'`
    ),
    '0',
    'RLS must isolate user A from reading user B email preferences'
  );

  // User A opts back in (true): clears marketing_unsubscribed_at to NULL.
  assert.equal(
    asAuthUser(
      emailPrefUsers.a,
      `SELECT marketing_opt_in::text
              || '|' || (marketing_unsubscribed_at IS NULL)::text
              || '|' || (updated_at IS NOT NULL)::text
       FROM rate.set_email_preferences(true)`
    ),
    'true|true|true',
    'set_email_preferences(true) must clear marketing_unsubscribed_at to NULL'
  );
  assert.equal(
    asAuthUser(
      emailPrefUsers.a,
      `SELECT (marketing_unsubscribed_at IS NULL)::text
       FROM rate.user_email_preferences
       WHERE user_id = '${emailPrefUsers.a}'`
    ),
    'true',
    'user A stored row must reflect marketing_unsubscribed_at IS NULL after opt-in'
  );

  // User B opts out (false): does not affect user A's opted-in row.
  assert.equal(
    asAuthUser(
      emailPrefUsers.b,
      `SELECT marketing_opt_in::text || '|' || (marketing_unsubscribed_at IS NOT NULL)::text
       FROM rate.set_email_preferences(false)`
    ),
    'false|true',
    'user B calling set_email_preferences(false) must opt out user B'
  );
  assert.equal(
    asAuthUser(
      emailPrefUsers.a,
      `SELECT (marketing_unsubscribed_at IS NULL)::text
       FROM rate.user_email_preferences
       WHERE user_id = '${emailPrefUsers.a}'`
    ),
    'true',
    'user B opting out must not affect user A opted-in row'
  );

  // Authenticated users still cannot directly INSERT/UPDATE/DELETE rate.user_email_preferences
  // (neither their own row nor another user's row).
  assert.throws(
    () =>
      asAuthUser(
        emailPrefUsers.a,
        `INSERT INTO rate.user_email_preferences (user_id, marketing_unsubscribed_at)
         VALUES ('${emailPrefUsers.b}', now())`
      ),
    /permission denied/,
    'authenticated must not directly insert into rate.user_email_preferences'
  );
  assert.throws(
    () =>
      asAuthUser(
        emailPrefUsers.a,
        `UPDATE rate.user_email_preferences
         SET marketing_unsubscribed_at = NULL
         WHERE user_id = '${emailPrefUsers.b}'`
      ),
    /permission denied/,
    'authenticated must not directly update another user row in rate.user_email_preferences'
  );
  assert.throws(
    () =>
      asAuthUser(
        emailPrefUsers.a,
        `DELETE FROM rate.user_email_preferences
         WHERE user_id = '${emailPrefUsers.b}'`
      ),
    /permission denied/,
    'authenticated must not directly delete another user row in rate.user_email_preferences'
  );

  // Community review moderation RPC & durable rejection ledger
  // (20270120600000 / 20270120700000 / 20270120800000, DOS/Rate#4638, #4777):
  // - Strict role ACLs (only service_role executes RPC; no DELETE on ledger).
  // - Rejects include_in_rating = true for fake or spam-flagged verdicts.
  // - Enforces fail-closed (applied = false) on non-admin approvals whenever an
  //   active tombstone exists (including delete-and-resubmit and edit-reset).
  // - Strict `^v[0-9]+-admin$` regex for human-admin overrides and clearing.
  for (const role of [
    'anon',
    'authenticated',
    'authenticator',
    'rate_worker',
  ]) {
    assert.throws(
      () =>
        asRole(
          role,
          `SELECT * FROM rate.commit_community_review_verdict(
             '00000000-0000-4000-8000-000000004777'::uuid,
             1, 'hash', 'authentic', 'authentic', true, 'ok'
           )`
        ),
      /permission denied/,
      `${role} must not execute rate.commit_community_review_verdict`
    );
    assert.throws(
      () =>
        asRole(role, 'SELECT count(*) FROM rate.review_moderation_rejections'),
      /permission denied/,
      `${role} must not read rate.review_moderation_rejections`
    );
  }
  assert.throws(
    () =>
      asRole(
        'service_role',
        'DELETE FROM rate.review_moderation_rejections WHERE false'
      ),
    /permission denied/,
    'service_role must not have DELETE privilege on durable rate.review_moderation_rejections'
  );

  // Rejects fake or spam-flagged reviews with include_in_rating = true (SQLSTATE 22023).
  assert.throws(
    () =>
      asRole(
        'service_role',
        `SELECT * FROM rate.commit_community_review_verdict(
           '00000000-0000-4000-8000-000000004777'::uuid,
           1, 'hash', 'fake', 'authentic', true, 'bad'
         )`
      ),
    /fake or spam-flagged reviews cannot be included in rating/
  );
  assert.throws(
    () =>
      asRole(
        'service_role',
        `SELECT * FROM rate.commit_community_review_verdict(
           '00000000-0000-4000-8000-000000004777'::uuid,
           1, 'hash', 'suspicious', 'seeding_fake', true, 'bad'
         )`
      ),
    /fake or spam-flagged reviews cannot be included in rating/
  );

  // Target presence CHECK constraint allows item-only tombstones and blocks all-null targets.
  const modUsers = {
    a: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa4777',
    b: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb4777',
  };
  const modReviews = {
    r1: '44444444-4444-4444-8444-444444444771',
    r2: '44444444-4444-4444-8444-444444444772',
    r3: '44444444-4444-4444-8444-444444444773',
  };
  sql(`
    INSERT INTO auth.users (id)
    VALUES ('${modUsers.a}'), ('${modUsers.b}')
    ON CONFLICT (id) DO NOTHING;
  `);
  assert.throws(
    () =>
      asRole(
        'service_role',
        `INSERT INTO rate.review_moderation_rejections (
           author_key, author_user_id, master_product_id, item_id, scope_key, last_verdict
         ) VALUES (
           '${modUsers.a}', '${modUsers.a}', NULL, NULL, 'item:none', 'fake'
         )`
      ),
    /review_moderation_rejections_target_present/,
    'review_moderation_rejections must require master_product_id or item_id'
  );
  asRole(
    'service_role',
    `INSERT INTO rate.review_moderation_rejections (
       author_key, author_user_id, master_product_id, item_id, scope_key, last_verdict, cleared_at
     ) VALUES (
       '${modUsers.b}', '${modUsers.b}', NULL, '99999999-9999-4999-8999-999999994777', 'item:99999999-9999-4999-8999-999999994777', 'suspicious', now()
     )`
  );

  // Seed a pending community review for modUsers.a on existing product 3333... / master 2222...
  sql(`
    INSERT INTO rate.reviews (id, product_id, platform_review_id, author_name, rating_star, comment, reviewer_type)
    VALUES ('${modReviews.r1}', '33333333-3333-4333-8333-333333333333', 'rate_comm_4777_r1', 'Tester A', 5, 'First review text', 'user');
    INSERT INTO rate.review_authors (review_id, author_user_id)
    VALUES ('${modReviews.r1}', '${modUsers.a}');
    INSERT INTO rate.review_flags (review_id, verdict, include_in_rating, detector, detector_version, generation, input_hash)
    VALUES (
      '${modReviews.r1}',
      'unanalyzed',
      false,
      'rate-community-guard',
      'v4',
      1,
      rate.review_input_hash('Tester A', 5::smallint, 'First review text')
    );
  `);
  const r1Hash = sql(
    `SELECT rate.review_input_hash('Tester A', 5::smallint, 'First review text')`
  );

  // Reject review r1 -> applied = true, records active tombstone with author_user_id.
  assert.equal(
    asRole(
      'service_role',
      `SELECT applied::text || '|' || verdict || '|' || include_in_rating::text
       FROM rate.commit_community_review_verdict(
         '${modReviews.r1}'::uuid, 1, '${r1Hash}',
         'fake', 'seeding_fake', false, 'spam detected', 0.95, '{}'::jsonb,
         'rate-community-guard', 'v4'
       )`
    ),
    'true|fake|false',
    'rejecting community review must apply and record durable rejection'
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT author_key || '|' || coalesce(author_user_id::text, 'NULL') || '|' || last_verdict || '|' || (cleared_at IS NULL)::text
       FROM rate.review_moderation_rejections
       WHERE author_key = '${modUsers.a}'`
    ),
    `${modUsers.a}|${modUsers.a}|fake|true`,
    'durable rejection tombstone must capture author_user_id and remain active'
  );

  // Delete r1 (BEFORE DELETE trigger preserves tombstone) and insert replacement review r2.
  sql(`
    DELETE FROM rate.reviews WHERE id = '${modReviews.r1}';
    INSERT INTO rate.reviews (id, product_id, platform_review_id, author_name, rating_star, comment, reviewer_type)
    VALUES ('${modReviews.r2}', '33333333-3333-4333-8333-333333333333', 'rate_comm_4777_r2', 'Tester A', 5, 'Clean replacement review', 'user');
    INSERT INTO rate.review_authors (review_id, author_user_id)
    VALUES ('${modReviews.r2}', '${modUsers.a}');
    INSERT INTO rate.review_flags (review_id, verdict, include_in_rating, detector, detector_version, generation, input_hash)
    VALUES (
      '${modReviews.r2}',
      'unanalyzed',
      false,
      'rate-community-guard',
      'v4',
      1,
      rate.review_input_hash('Tester A', 5::smallint, 'Clean replacement review')
    );
  `);
  const r2Hash = sql(
    `SELECT rate.review_input_hash('Tester A', 5::smallint, 'Clean replacement review')`
  );

  // Automated approval AND loose/spoofed admin strings must fail closed (applied = false).
  for (const badVersion of [
    'v4',
    'admin',
    'v4-admin-spoof',
    'v4_admin',
    'v-admin',
  ]) {
    assert.equal(
      asRole(
        'service_role',
        `SELECT applied::text || '|' || include_in_rating::text
         FROM rate.commit_community_review_verdict(
           '${modReviews.r2}'::uuid, 1, '${r2Hash}',
           'authentic', 'authentic', true, 'auto', 0.05, '{}'::jsonb,
           'rate-community-guard', '${badVersion}'
         )`
      ),
      'false|false',
      `non-strict detector_version '${badVersion}' must fail closed on active rejection`
    );
  }

  // Strict versioned human admin marker (^v[0-9]+-admin$) overrides and clears tombstone.
  assert.equal(
    asRole(
      'service_role',
      `SELECT applied::text || '|' || verdict || '|' || include_in_rating::text
       FROM rate.commit_community_review_verdict(
         '${modReviews.r2}'::uuid, 1, '${r2Hash}',
         'authentic', 'authentic', true, 'admin approved', 0.02, '{}'::jsonb,
         'rate-community-guard', 'v4-admin'
       )`
    ),
    'true|authentic|true',
    'strict v4-admin override must succeed'
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT (cleared_at IS NOT NULL)::text
       FROM rate.review_moderation_rejections
       WHERE author_key = '${modUsers.a}'`
    ),
    'true',
    'strict admin override must clear active durable rejection tombstone'
  );

  // Edit-reset trigger (trg_review_flags_record_rejection_on_reset):
  // resetting a flagged review_flags row back to 'unanalyzed' records a new active tombstone
  // so subsequent non-admin auto-approval fails closed.
  sql(`
    INSERT INTO rate.reviews (id, product_id, platform_review_id, author_name, rating_star, comment, reviewer_type)
    VALUES ('${modReviews.r3}', '33333333-3333-4333-8333-333333333333', 'rate_comm_4777_r3', 'Tester B', 4, 'Suspicious review text', 'user');
    INSERT INTO rate.review_authors (review_id, author_user_id)
    VALUES ('${modReviews.r3}', '${modUsers.b}');
    INSERT INTO rate.review_flags (review_id, verdict, flag_category, include_in_rating, detector, detector_version, generation, input_hash)
    VALUES (
      '${modReviews.r3}',
      'suspicious',
      'low_value_coin_spam',
      false,
      'rate-community-guard',
      'v4',
      1,
      rate.review_input_hash('Tester B', 4::smallint, 'Suspicious review text')
    );
    UPDATE rate.review_flags
    SET verdict = 'unanalyzed',
        generation = 2
    WHERE review_id = '${modReviews.r3}';
  `);
  const r3Hash = sql(
    `SELECT rate.review_input_hash('Tester B', 4::smallint, 'Suspicious review text')`
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT last_verdict || '|' || coalesce(last_flag_category, 'NULL') || '|' || (cleared_at IS NULL)::text
       FROM rate.review_moderation_rejections
       WHERE author_key = '${modUsers.b}'
         AND master_product_id = '22222222-2222-4222-8222-222222222222'`
    ),
    'suspicious|low_value_coin_spam|true',
    'resetting flagged review_flags row to unanalyzed must record active rejection tombstone'
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT applied::text || '|' || include_in_rating::text
       FROM rate.commit_community_review_verdict(
         '${modReviews.r3}'::uuid, 2, '${r3Hash}',
         'authentic', 'authentic', true, 'auto after edit', 0.05, '{}'::jsonb,
         'rate-community-guard', 'v4'
       )`
    ),
    'false|false',
    'non-admin approval after edit-reset tombstone must fail closed'
  );

  // BEFORE DELETE trigger (trg_reviews_record_flagged_deletion, DOS/Rate#4783):
  // deleting a directly-seeded flagged community review (regex-flagged path)
  // that has NO preexisting rate.review_moderation_rejections row must create
  // an active rejection tombstone so a replacement review by the same author
  // on the same target fails closed.
  const flaggedDeletionUser = 'cccccccc-cccc-4ccc-8ccc-cccccccc4783';
  const flaggedDeletionReviews = {
    seeded: '44444444-4444-4444-8444-444444444781',
    replacement: '44444444-4444-4444-8444-444444444782',
  };
  sql(`
    INSERT INTO auth.users (id)
    VALUES ('${flaggedDeletionUser}')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO rate.reviews (id, product_id, platform_review_id, author_name, rating_star, comment, reviewer_type)
    VALUES ('${flaggedDeletionReviews.seeded}', '33333333-3333-4333-8333-333333333333', 'rate_comm_4783_r1', 'Tester C', 5, 'Regex-flagged review text', 'user');
    INSERT INTO rate.review_authors (review_id, author_user_id)
    VALUES ('${flaggedDeletionReviews.seeded}', '${flaggedDeletionUser}');
    INSERT INTO rate.review_flags (review_id, verdict, flag_category, include_in_rating, detector, detector_version, generation, input_hash)
    VALUES (
      '${flaggedDeletionReviews.seeded}',
      'suspicious',
      'low_value_coin_spam',
      false,
      'rate-community-guard',
      'v4',
      1,
      rate.review_input_hash('Tester C', 5::smallint, 'Regex-flagged review text')
    );
  `);
  assert.equal(
    asRole(
      'service_role',
      `SELECT count(*)::text
       FROM rate.review_moderation_rejections
       WHERE author_key = '${flaggedDeletionUser}'`
    ),
    '0',
    'directly-seeded flagged review must have no preexisting rejection tombstone prior to deletion'
  );

  sql(
    `DELETE FROM rate.reviews WHERE id = '${flaggedDeletionReviews.seeded}';`
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT author_key || '|' || coalesce(author_user_id::text, 'NULL') || '|' || last_verdict || '|' || coalesce(last_flag_category, 'NULL') || '|' || (cleared_at IS NULL)::text
       FROM rate.review_moderation_rejections
       WHERE author_key = '${flaggedDeletionUser}'
         AND master_product_id = '22222222-2222-4222-8222-222222222222'`
    ),
    `${flaggedDeletionUser}|${flaggedDeletionUser}|suspicious|low_value_coin_spam|true`,
    'deleting directly-seeded flagged review must create active rejection tombstone with author_user_id and verdict'
  );

  sql(`
    INSERT INTO rate.reviews (id, product_id, platform_review_id, author_name, rating_star, comment, reviewer_type)
    VALUES ('${flaggedDeletionReviews.replacement}', '33333333-3333-4333-8333-333333333333', 'rate_comm_4783_r2', 'Tester C', 5, 'Clean replacement after direct flag delete', 'user');
    INSERT INTO rate.review_authors (review_id, author_user_id)
    VALUES ('${flaggedDeletionReviews.replacement}', '${flaggedDeletionUser}');
    INSERT INTO rate.review_flags (review_id, verdict, include_in_rating, detector, detector_version, generation, input_hash)
    VALUES (
      '${flaggedDeletionReviews.replacement}',
      'unanalyzed',
      false,
      'rate-community-guard',
      'v4',
      1,
      rate.review_input_hash('Tester C', 5::smallint, 'Clean replacement after direct flag delete')
    );
  `);
  const flaggedDeletionReplacementHash = sql(
    `SELECT rate.review_input_hash('Tester C', 5::smallint, 'Clean replacement after direct flag delete')`
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT applied::text || '|' || verdict || '|' || include_in_rating::text
       FROM rate.commit_community_review_verdict(
         '${flaggedDeletionReviews.replacement}'::uuid, 1, '${flaggedDeletionReplacementHash}',
         'authentic', 'authentic', true, 'auto after delete', 0.05, '{}'::jsonb,
         'rate-community-guard', 'v4'
       )`
    ),
    'false|unanalyzed|false',
    'replacement community review after flagged deletion trigger tombstone must fail closed'
  );
  assert.equal(
    asRole(
      'service_role',
      `SELECT verdict || '|' || include_in_rating::text
       FROM rate.review_flags
       WHERE review_id = '${flaggedDeletionReviews.replacement}'`
    ),
    'unanalyzed|false',
    'replacement review_flags row must remain unanalyzed and excluded from rating'
  );

  console.log(
    `Rate migration replay passed: ${migrations.length} migrations applied twice on PostgreSQL 17, catalog/queue/vote RPCs exercised`
  );
} finally {
  removeContainer();
}
