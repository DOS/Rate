-- =============================================================================
-- Migration: 20270120570000_rate_product_origin_profiles.sql
-- Purpose (Open-Core reference mirror for DOS/DOS.Me#3059, Refs DOS/Rate#4418,
-- DOS/Rate#4412, Option A2):
--   Master-level standalone Country of Origin sidecar table in schema `rate`:
--   1. Table `rate.product_origin_profiles`: 1-to-1 sidecar anchored to
--      `rate.master_products(id)` (ON DELETE CASCADE) storing canonical
--      ISO 3166-1 alpha-2 `country_of_origin`, explicit fail-closed
--      `origin_status` (`resolved` | `conflicted` | `unknown`),
--      `conflicting_countries`, 5-tier `provenance`, `source_url`, and
--      `source_listing_count` for FMCG and identifier-less physical products
--      without altering or bloating `rate.master_products`.
--   2. Partial B-tree indexes for resolved country filtering/SEO and the
--      conflicted review queue.
--   3. Guard trigger `rate.product_origin_profiles_guard()` validating
--      ISO-2 elements and distinctness of `conflicting_countries`, preserving
--      `created_at`, and refreshing `updated_at = now()` on UPDATE.
--   4. Strict RLS and least-privilege grants: public read-only SELECT for
--      `anon` and `authenticated`, full write management for `service_role`,
--      and zero table privileges for `PUBLIC`, `authenticator`, and
--      `rate_worker`.
--
-- IMPORTANT: This file is the Open-Core reference mirror in `DOS/Rate`.
-- Official deployment to shared Prod Supabase (`gulptwduchsjcsbndmua`) is
-- executed strictly through the `DOS/DOS.Me/supabase/migrations/` ledger.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17.
-- Scoped strictly to schema `rate` (no cross-schema foreign keys).
--
-- Rollback reference (manual emergency rollback only; never run on prod without
-- owner approval):
--   BEGIN;
--   DROP TRIGGER IF EXISTS trg_product_origin_profiles_guard ON rate.product_origin_profiles;
--   DROP FUNCTION IF EXISTS rate.product_origin_profiles_guard();
--   DROP TABLE IF EXISTS rate.product_origin_profiles;
--   COMMIT;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- =============================================================================
-- 1. Table `rate.product_origin_profiles`
-- =============================================================================

CREATE TABLE IF NOT EXISTS rate.product_origin_profiles (
  master_product_id     uuid PRIMARY KEY REFERENCES rate.master_products(id) ON DELETE CASCADE,
  country_of_origin     text NULL,
  origin_status         text NOT NULL DEFAULT 'unknown',
  conflicting_countries text[] NULL,
  provenance            text NOT NULL DEFAULT 'open_catalog',
  source_url            text NULL,
  source_listing_count  integer NOT NULL DEFAULT 1,
  verified_at           timestamptz NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_origin_profiles_country_of_origin_check CHECK (
    country_of_origin IS NULL OR country_of_origin ~ '^[A-Z]{2}$'
  ),
  CONSTRAINT product_origin_profiles_origin_status_check CHECK (
    origin_status IN ('resolved', 'conflicted', 'unknown')
  ),
  CONSTRAINT product_origin_profiles_conflicting_countries_check CHECK (
    conflicting_countries IS NULL
    OR (
      array_ndims(conflicting_countries) = 1
      AND cardinality(conflicting_countries) >= 2
      AND array_position(conflicting_countries, NULL) IS NULL
    )
  ),
  CONSTRAINT product_origin_profiles_resolved_country_check CHECK (
    (origin_status = 'resolved') = (country_of_origin IS NOT NULL)
  ),
  CONSTRAINT product_origin_profiles_conflicted_requires_countries_check CHECK (
    origin_status <> 'conflicted'
    OR (
      conflicting_countries IS NOT NULL
      AND cardinality(conflicting_countries) >= 2
    )
  ),
  CONSTRAINT product_origin_profiles_non_conflicted_null_countries_check CHECK (
    origin_status = 'conflicted' OR conflicting_countries IS NULL
  ),
  CONSTRAINT product_origin_profiles_provenance_check CHECK (
    provenance IN (
      'brand_official',
      'authorized_distributor',
      'regulatory_registry',
      'open_catalog',
      'community_verified'
    )
  ),
  CONSTRAINT product_origin_profiles_source_url_check CHECK (
    source_url IS NULL
    OR (char_length(source_url) <= 1000 AND source_url ~* '^https?://')
  ),
  CONSTRAINT product_origin_profiles_source_listing_count_check CHECK (
    source_listing_count >= 0
  )
);

-- Ensure pre-existing tables created with the legacy 'resolved' default align
-- with the fail-closed 'unknown' default (DOS/DOS.Me#3059, DOS/Rate#4426).
ALTER TABLE rate.product_origin_profiles
  ALTER COLUMN origin_status SET DEFAULT 'unknown';

CREATE INDEX IF NOT EXISTS idx_product_origin_profiles_resolved_country
  ON rate.product_origin_profiles (country_of_origin)
  WHERE origin_status = 'resolved';

CREATE INDEX IF NOT EXISTS idx_product_origin_profiles_conflicted
  ON rate.product_origin_profiles (updated_at DESC)
  WHERE origin_status = 'conflicted';

-- =============================================================================
-- 2. Integrity & Timestamp Guard Trigger Function
-- =============================================================================

CREATE OR REPLACE FUNCTION rate.product_origin_profiles_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_code         text;
  v_distinct_cnt integer;
BEGIN
  IF NEW.conflicting_countries IS NOT NULL THEN
    FOREACH v_code IN ARRAY NEW.conflicting_countries LOOP
      IF v_code IS NULL OR v_code !~ '^[A-Z]{2}$' THEN
        RAISE EXCEPTION 'Each element of rate.product_origin_profiles.conflicting_countries must be an uppercase ISO-2 code';
      END IF;
    END LOOP;

    SELECT count(DISTINCT c)
    INTO v_distinct_cnt
    FROM pg_catalog.unnest(NEW.conflicting_countries) AS t(c);

    IF v_distinct_cnt <> pg_catalog.cardinality(NEW.conflicting_countries) THEN
      RAISE EXCEPTION 'rate.product_origin_profiles.conflicting_countries must not contain duplicate country codes';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    NEW.created_at := OLD.created_at;
    NEW.updated_at := pg_catalog.now();
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION rate.product_origin_profiles_guard()
  FROM PUBLIC, anon, authenticated, service_role;

DO $revoke_origin_profiles_guard_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.product_origin_profiles_guard() FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.product_origin_profiles_guard() FROM rate_worker;
  END IF;
END
$revoke_origin_profiles_guard_extra_roles$;

DROP TRIGGER IF EXISTS trg_product_origin_profiles_guard ON rate.product_origin_profiles;
CREATE TRIGGER trg_product_origin_profiles_guard
  BEFORE INSERT OR UPDATE ON rate.product_origin_profiles
  FOR EACH ROW
  EXECUTE FUNCTION rate.product_origin_profiles_guard();

-- =============================================================================
-- 3. Row Level Security & Least-Privilege Grants
-- =============================================================================

ALTER TABLE rate.product_origin_profiles ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE rate.product_origin_profiles
  FROM PUBLIC, anon, authenticated;

DO $revoke_origin_profiles_table_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON TABLE rate.product_origin_profiles FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON TABLE rate.product_origin_profiles FROM rate_worker;
  END IF;
END
$revoke_origin_profiles_table_extra_roles$;

GRANT SELECT ON TABLE rate.product_origin_profiles
  TO anon, authenticated;

GRANT ALL ON TABLE rate.product_origin_profiles
  TO service_role;

DROP POLICY IF EXISTS "Public reads product_origin_profiles" ON rate.product_origin_profiles;
CREATE POLICY "Public reads product_origin_profiles"
  ON rate.product_origin_profiles
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Service role manages product_origin_profiles" ON rate.product_origin_profiles;
CREATE POLICY "Service role manages product_origin_profiles"
  ON rate.product_origin_profiles
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- =============================================================================
-- 4. Post-Condition Verification
-- =============================================================================

DO $verify$
DECLARE
  v_rls_enabled   boolean;
  v_idx           text;
  v_con           text;
  v_role_oid      oid;
  v_anon_oid      oid := pg_catalog.to_regrole('anon');
  v_auth_user_oid oid := pg_catalog.to_regrole('authenticated');
  v_auth_oid      oid := pg_catalog.to_regrole('authenticator');
  v_worker_oid    oid := pg_catalog.to_regrole('rate_worker');
  v_service_oid   oid := pg_catalog.to_regrole('service_role');
  v_guard_oid     regprocedure := 'rate.product_origin_profiles_guard()'::regprocedure;
BEGIN
  -- Verify table and RLS are present
  SELECT c.relrowsecurity INTO v_rls_enabled
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'rate'
    AND c.relname = 'product_origin_profiles';

  IF v_rls_enabled IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'RLS must be enabled on rate.product_origin_profiles';
  END IF;

  -- Verify primary key constraint on master_product_id
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'rate'
      AND t.relname = 'product_origin_profiles'
      AND c.contype = 'p'
  ) THEN
    RAISE EXCEPTION 'Missing primary key on rate.product_origin_profiles';
  END IF;

  -- Verify origin_status default is fail-closed 'unknown'
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attrdef d
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = d.adrelid
     AND a.attnum = d.adnum
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'rate'
      AND c.relname = 'product_origin_profiles'
      AND a.attname = 'origin_status'
      AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) = '''unknown''::text'
  ) THEN
    RAISE EXCEPTION 'rate.product_origin_profiles.origin_status default must be unknown';
  END IF;

  -- Verify all expected CHECK constraints exist
  FOREACH v_con IN ARRAY ARRAY[
    'product_origin_profiles_country_of_origin_check',
    'product_origin_profiles_origin_status_check',
    'product_origin_profiles_conflicting_countries_check',
    'product_origin_profiles_resolved_country_check',
    'product_origin_profiles_conflicted_requires_countries_check',
    'product_origin_profiles_non_conflicted_null_countries_check',
    'product_origin_profiles_provenance_check',
    'product_origin_profiles_source_url_check',
    'product_origin_profiles_source_listing_count_check'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'rate'
        AND t.relname = 'product_origin_profiles'
        AND c.contype = 'c'
        AND c.conname = v_con
    ) THEN
      RAISE EXCEPTION 'Missing expected CHECK constraint % on rate.product_origin_profiles', v_con;
    END IF;
  END LOOP;

  -- Verify expected partial indexes exist
  FOREACH v_idx IN ARRAY ARRAY[
    'idx_product_origin_profiles_resolved_country',
    'idx_product_origin_profiles_conflicted'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_indexes
      WHERE schemaname = 'rate'
        AND tablename = 'product_origin_profiles'
        AND indexname = v_idx
    ) THEN
      RAISE EXCEPTION 'Missing expected index rate.%', v_idx;
    END IF;
  END LOOP;

  -- Verify guard trigger fires on BEFORE INSERT OR UPDATE
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'rate'
      AND c.relname = 'product_origin_profiles'
      AND t.tgname = 'trg_product_origin_profiles_guard'
      AND NOT t.tgisinternal
      AND (t.tgtype & 2) <> 0
      AND (t.tgtype & 4) <> 0
      AND (t.tgtype & 16) <> 0
  ) THEN
    RAISE EXCEPTION 'Trigger trg_product_origin_profiles_guard must fire on BEFORE INSERT OR UPDATE';
  END IF;

  -- Verify zero EXECUTE on trigger function for runtime roles
  FOREACH v_role_oid IN ARRAY ARRAY[v_anon_oid, v_auth_user_oid, v_auth_oid, v_worker_oid, v_service_oid] LOOP
    IF v_role_oid IS NOT NULL
       AND pg_catalog.has_function_privilege(v_role_oid, v_guard_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'Role % must not have EXECUTE on rate.product_origin_profiles_guard()', v_role_oid::regrole;
    END IF;
  END LOOP;

  -- Verify zero authenticator/rate_worker privileges on rate.product_origin_profiles
  FOREACH v_role_oid IN ARRAY ARRAY[v_auth_oid, v_worker_oid] LOOP
    IF v_role_oid IS NOT NULL THEN
      IF pg_catalog.has_table_privilege(v_role_oid, 'rate.product_origin_profiles', 'SELECT')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.product_origin_profiles', 'INSERT')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.product_origin_profiles', 'UPDATE')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.product_origin_profiles', 'DELETE') THEN
        RAISE EXCEPTION 'Role % must not have table privileges on rate.product_origin_profiles', v_role_oid::regrole;
      END IF;
    END IF;
  END LOOP;

  -- Verify anon & authenticated have SELECT only (zero writes)
  FOREACH v_role_oid IN ARRAY ARRAY[v_anon_oid, v_auth_user_oid] LOOP
    IF v_role_oid IS NOT NULL THEN
      IF NOT pg_catalog.has_table_privilege(v_role_oid, 'rate.product_origin_profiles', 'SELECT') THEN
        RAISE EXCEPTION 'Role % must have SELECT on rate.product_origin_profiles', v_role_oid::regrole;
      END IF;
      IF pg_catalog.has_table_privilege(v_role_oid, 'rate.product_origin_profiles', 'INSERT')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.product_origin_profiles', 'UPDATE')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.product_origin_profiles', 'DELETE') THEN
        RAISE EXCEPTION 'Role % must not have write privileges on rate.product_origin_profiles', v_role_oid::regrole;
      END IF;
    END IF;
  END LOOP;

  -- Verify service_role has full CRUD privileges
  IF v_service_oid IS NOT NULL THEN
    IF NOT (
      pg_catalog.has_table_privilege(v_service_oid, 'rate.product_origin_profiles', 'SELECT')
      AND pg_catalog.has_table_privilege(v_service_oid, 'rate.product_origin_profiles', 'INSERT')
      AND pg_catalog.has_table_privilege(v_service_oid, 'rate.product_origin_profiles', 'UPDATE')
      AND pg_catalog.has_table_privilege(v_service_oid, 'rate.product_origin_profiles', 'DELETE')
    ) THEN
      RAISE EXCEPTION 'service_role must have full privileges on rate.product_origin_profiles';
    END IF;
  END IF;
END
$verify$;

COMMIT;
