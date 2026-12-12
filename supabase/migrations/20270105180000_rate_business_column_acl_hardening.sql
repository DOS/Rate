-- =============================================================================
-- Migration: 20270105180000_rate_business_column_acl_hardening.sql
-- Purpose (DOS/DOS.Me#2538, Refs #2529, Refs DOS/Rate#3701):
--   Harden column-level SELECT ACLs on `rate.businesses` and
--   `rate.business_listings` so `authenticated` (and `anon`) can only select
--   safe public display columns directly via PostgREST.
--
--   Background:
--   Migration 20270103230000_rate_business_profiles_and_listings.sql granted
--   `authenticated` column-level SELECT on sensitive/internal fields
--   (`rate.businesses`: contact_email, contact_phone, tax_id,
--   dos_organization_id, created_by, metadata; `rate.business_listings`:
--   claim_id, moderation_note, reviewed_at, created_by, metadata) while its
--   `authenticated` SELECT RLS policies allow any signed-in user to read
--   verified businesses and their approved listings without membership.
--   Rate.vn reads owner and admin fields exclusively through `service_role`
--   server APIs, so `authenticated` only needs the public display column set.
--
-- Replay-safe: idempotent and safe to execute multiple times on PostgreSQL 17.
-- Scoped strictly to schema `rate`.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- =============================================================================
-- 1. Harden column-level SELECT ACLs on `rate.businesses`
-- =============================================================================

-- Revoke all table-level and column-level privileges from non-service roles
-- first so no table-wide SELECT or lingering sensitive column grant survives.
REVOKE ALL ON TABLE rate.businesses
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker;

-- Grant only safe public display columns to anon and authenticated.
-- Sensitive/internal columns (contact_email, contact_phone, tax_id,
-- dos_organization_id, verified_by, created_by, metadata) remain service_role-only.
GRANT SELECT (
  id,
  slug,
  name,
  legal_name,
  primary_type,
  business_roles,
  country_code,
  website_url,
  primary_domain,
  additional_domains,
  logo_url,
  description,
  verification_status,
  domain_verified_at,
  verified_at,
  created_at,
  updated_at
) ON TABLE rate.businesses TO anon, authenticated;

GRANT ALL ON TABLE rate.businesses TO service_role;

COMMENT ON TABLE rate.businesses IS
  'Multi-role, website-anchored business profiles on Rate.vn (DOS/DOS.Me#2529, hardened in DOS/DOS.Me#2538, Refs DOS/Rate#3701). Writes and sensitive/owner reads go through service_role; direct anon/authenticated reads are restricted to safe public display columns.';

-- =============================================================================
-- 2. Harden column-level SELECT ACLs on `rate.business_listings`
-- =============================================================================

REVOKE ALL ON TABLE rate.business_listings
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker;

-- Grant only safe public display columns to anon and authenticated.
-- Sensitive/internal columns (claim_id, moderation_note, reviewed_by,
-- reviewed_at, created_by, metadata) remain service_role-only.
GRANT SELECT (
  id,
  business_id,
  item_id,
  master_product_id,
  merchant_id,
  listing_kind,
  relationship_role,
  title,
  category_slug,
  summary,
  website_url,
  address,
  province,
  price_vnd,
  status,
  created_at,
  updated_at
) ON TABLE rate.business_listings TO anon, authenticated;

GRANT ALL ON TABLE rate.business_listings TO service_role;

COMMENT ON TABLE rate.business_listings IS
  'Business-managed item listings with multi-role catalog relationships and moderation workflow (DOS/DOS.Me#2529, hardened in DOS/DOS.Me#2538, Refs DOS/Rate#3701). Writes and sensitive/moderation reads go through service_role; direct anon/authenticated reads are restricted to safe public display columns.';

-- =============================================================================
-- 3. Invariant Self-Checks
-- =============================================================================

DO $verify_business_column_acl_hardening$
DECLARE
  v_table              text;
  v_rls_enabled        boolean;
  v_col                text;
  v_role_name          text;
  v_role_oid           oid;
  v_authenticator_oid  oid := pg_catalog.to_regrole('authenticator');
  v_worker_oid         oid := pg_catalog.to_regrole('rate_worker');
  v_service_oid        oid := pg_catalog.to_regrole('service_role');
  v_businesses_safe    text[] := ARRAY[
    'id',
    'slug',
    'name',
    'legal_name',
    'primary_type',
    'business_roles',
    'country_code',
    'website_url',
    'primary_domain',
    'additional_domains',
    'logo_url',
    'description',
    'verification_status',
    'domain_verified_at',
    'verified_at',
    'created_at',
    'updated_at'
  ];
  v_businesses_denied  text[] := ARRAY[
    'contact_email',
    'contact_phone',
    'tax_id',
    'dos_organization_id',
    'verified_by',
    'created_by',
    'metadata'
  ];
  v_listings_safe      text[] := ARRAY[
    'id',
    'business_id',
    'item_id',
    'master_product_id',
    'merchant_id',
    'listing_kind',
    'relationship_role',
    'title',
    'category_slug',
    'summary',
    'website_url',
    'address',
    'province',
    'price_vnd',
    'status',
    'created_at',
    'updated_at'
  ];
  v_listings_denied    text[] := ARRAY[
    'claim_id',
    'moderation_note',
    'reviewed_by',
    'reviewed_at',
    'created_by',
    'metadata'
  ];
BEGIN
  -- 3a. RLS must remain enabled on both hardened tables.
  FOREACH v_table IN ARRAY ARRAY['businesses', 'business_listings'] LOOP
    SELECT c.relrowsecurity INTO v_rls_enabled
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'rate'
      AND c.relname = v_table;

    IF v_rls_enabled IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'RLS must remain enabled on rate.%', v_table;
    END IF;
  END LOOP;

  -- 3b. PUBLIC must have zero table or column privileges on both tables.
  FOREACH v_table IN ARRAY ARRAY['rate.businesses', 'rate.business_listings'] LOOP
    IF pg_catalog.has_table_privilege('public', v_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR pg_catalog.has_any_column_privilege('public', v_table, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'PUBLIC must not have any privileges on %', v_table;
    END IF;
  END LOOP;

  -- 3c. authenticator and rate_worker must have zero table or column privileges.
  FOREACH v_role_oid IN ARRAY ARRAY[v_authenticator_oid, v_worker_oid] LOOP
    IF v_role_oid IS NOT NULL THEN
      FOREACH v_table IN ARRAY ARRAY['rate.businesses', 'rate.business_listings'] LOOP
        IF pg_catalog.has_table_privilege(v_role_oid, v_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
           OR pg_catalog.has_any_column_privilege(v_role_oid, v_table, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
          RAISE EXCEPTION 'Role % must not have any privileges on %', v_role_oid::regrole, v_table;
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  -- 3d. anon and authenticated: no table-level SELECT, no write privileges,
  --     zero SELECT on sensitive/internal columns, and SELECT preserved on all
  --     safe public display columns.
  FOREACH v_role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    v_role_oid := pg_catalog.to_regrole(v_role_name);
    IF v_role_oid IS NULL THEN
      RAISE EXCEPTION 'Expected runtime role % to exist', v_role_name;
    END IF;

    FOREACH v_table IN ARRAY ARRAY['rate.businesses', 'rate.business_listings'] LOOP
      IF pg_catalog.has_table_privilege(v_role_oid, v_table, 'SELECT') THEN
        RAISE EXCEPTION '% must not have table-level SELECT on %', v_role_name, v_table;
      END IF;

      IF pg_catalog.has_table_privilege(v_role_oid, v_table, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
         OR pg_catalog.has_any_column_privilege(v_role_oid, v_table, 'INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION '% must not have write or DDL privileges on %', v_role_name, v_table;
      END IF;
    END LOOP;

    FOREACH v_col IN ARRAY v_businesses_denied LOOP
      IF pg_catalog.has_column_privilege(v_role_oid, 'rate.businesses', v_col, 'SELECT') THEN
        RAISE EXCEPTION '% must not have SELECT on rate.businesses.%', v_role_name, v_col;
      END IF;
    END LOOP;

    FOREACH v_col IN ARRAY v_businesses_safe LOOP
      IF NOT pg_catalog.has_column_privilege(v_role_oid, 'rate.businesses', v_col, 'SELECT') THEN
        RAISE EXCEPTION '% must retain SELECT on safe column rate.businesses.%', v_role_name, v_col;
      END IF;
    END LOOP;

    FOREACH v_col IN ARRAY v_listings_denied LOOP
      IF pg_catalog.has_column_privilege(v_role_oid, 'rate.business_listings', v_col, 'SELECT') THEN
        RAISE EXCEPTION '% must not have SELECT on rate.business_listings.%', v_role_name, v_col;
      END IF;
    END LOOP;

    FOREACH v_col IN ARRAY v_listings_safe LOOP
      IF NOT pg_catalog.has_column_privilege(v_role_oid, 'rate.business_listings', v_col, 'SELECT') THEN
        RAISE EXCEPTION '% must retain SELECT on safe column rate.business_listings.%', v_role_name, v_col;
      END IF;
    END LOOP;
  END LOOP;

  -- 3e. service_role must retain full table and sensitive-column access.
  IF v_service_oid IS NULL THEN
    RAISE EXCEPTION 'Expected runtime role service_role to exist';
  END IF;

  FOREACH v_table IN ARRAY ARRAY['rate.businesses', 'rate.business_listings'] LOOP
    IF NOT (
      pg_catalog.has_table_privilege(v_service_oid, v_table, 'SELECT')
      AND pg_catalog.has_table_privilege(v_service_oid, v_table, 'INSERT')
      AND pg_catalog.has_table_privilege(v_service_oid, v_table, 'UPDATE')
      AND pg_catalog.has_table_privilege(v_service_oid, v_table, 'DELETE')
    ) THEN
      RAISE EXCEPTION 'service_role must retain full CRUD privileges on %', v_table;
    END IF;
  END LOOP;

  FOREACH v_col IN ARRAY v_businesses_denied LOOP
    IF NOT pg_catalog.has_column_privilege(v_service_oid, 'rate.businesses', v_col, 'SELECT') THEN
      RAISE EXCEPTION 'service_role must retain SELECT on rate.businesses.%', v_col;
    END IF;
  END LOOP;

  FOREACH v_col IN ARRAY v_listings_denied LOOP
    IF NOT pg_catalog.has_column_privilege(v_service_oid, 'rate.business_listings', v_col, 'SELECT') THEN
      RAISE EXCEPTION 'service_role must retain SELECT on rate.business_listings.%', v_col;
    END IF;
  END LOOP;
END
$verify_business_column_acl_hardening$;

COMMIT;
