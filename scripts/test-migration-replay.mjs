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
  // Populate verified + pending businesses and approved/draft listings so RLS
  // row-level visibility is exercised directly as anon without status filters.
  sql(`
    INSERT INTO auth.users (id)
    VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701');
    INSERT INTO rate.businesses (
      id, slug, name, primary_type, business_roles, country_code,
      verification_status, created_by
    )
    VALUES
      (
        '11111111-1111-4111-8111-111111113701',
        'replay-verified-biz',
        'Replay Verified Business',
        'seller',
        ARRAY['seller']::text[],
        'VN',
        'verified',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701'
      ),
      (
        '11111111-1111-4111-8111-111111113702',
        'replay-pending-biz',
        'Replay Pending Business',
        'seller',
        ARRAY['seller']::text[],
        'VN',
        'pending',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701'
      );
    INSERT INTO rate.business_listings (
      id, business_id, listing_kind, relationship_role, title, status, created_by
    )
    VALUES
      (
        '44444444-4444-4444-8444-444444443701',
        '11111111-1111-4111-8111-111111113701',
        'product',
        'authorized_seller',
        'Approved listing on verified business',
        'approved',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701'
      ),
      (
        '44444444-4444-4444-8444-444444443702',
        '11111111-1111-4111-8111-111111113701',
        'service',
        'service_provider',
        'Draft listing on verified business',
        'draft',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701'
      ),
      (
        '44444444-4444-4444-8444-444444443703',
        '11111111-1111-4111-8111-111111113702',
        'product',
        'authorized_seller',
        'Approved listing on pending business',
        'approved',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa3701'
      );
  `);
  assert.equal(
    asRole(
      'anon',
      `SELECT string_agg(id::text, ',' ORDER BY id) FROM rate.businesses`
    ),
    '11111111-1111-4111-8111-111111113701',
    'anon RLS exposes only verified businesses'
  );
  assert.equal(
    asRole(
      'anon',
      `SELECT string_agg(id::text, ',' ORDER BY id) FROM rate.business_listings`
    ),
    '44444444-4444-4444-8444-444444443701',
    'anon RLS exposes only approved listings belonging to verified businesses'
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

  console.log(
    `Rate migration replay passed: ${migrations.length} migrations applied twice on PostgreSQL 17, catalog/queue/vote RPCs exercised`
  );
} finally {
  removeContainer();
}
