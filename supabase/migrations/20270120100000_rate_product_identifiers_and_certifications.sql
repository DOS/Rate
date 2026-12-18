-- =============================================================================
-- Migration: 20270120100000_rate_product_identifiers_and_certifications.sql
-- Purpose (DOS/DOS.Me#2995, Refs DOS/Rate#4334, DOS/Rate#4317):
--   Product Origin Verification Phase 2 schema in schema `rate`:
--   1. Table `rate.product_identifiers`: 1-to-many SKU-level public catalog
--      identifiers anchored to `rate.master_products(id)` (and optionally
--      `rate.items(id)`). Never stores unit-level PII, Serial, or IMEI.
--   2. Table `rate.product_certifications`: 1-to-many Vietnam Decree 43/2017 &
--      111/2021 packaging and regulatory filings anchored to
--      `rate.master_products(id)` and/or `rate.items(id)`, with a conditional
--      FK to `rate.businesses(id)` when present.
--   3. Guard trigger `rate.product_origin_tables_guard()` preserving
--      `created_at` and refreshing `updated_at = now()` on UPDATE.
--   4. Strict RLS and least-privilege grants: public read-only SELECT for
--      `anon` and `authenticated`, full write management for `service_role`,
--      and zero table privileges for `PUBLIC`, `authenticator`, and
--      `rate_worker`.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17.
-- Scoped strictly to schema `rate` (no cross-schema foreign keys).
--
-- Rollback reference (manual emergency rollback only; never run on prod without
-- owner approval):
--   BEGIN;
--   DROP TRIGGER IF EXISTS trg_product_certifications_guard ON rate.product_certifications;
--   DROP TRIGGER IF EXISTS trg_product_identifiers_guard ON rate.product_identifiers;
--   DROP FUNCTION IF EXISTS rate.product_origin_tables_guard();
--   DROP TABLE IF EXISTS rate.product_certifications;
--   DROP TABLE IF EXISTS rate.product_identifiers;
--   COMMIT;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- =============================================================================
-- 1. Table `rate.product_identifiers`
-- =============================================================================

CREATE TABLE IF NOT EXISTS rate.product_identifiers (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_product_id      uuid NOT NULL REFERENCES rate.master_products(id) ON DELETE CASCADE,
  item_id                uuid NULL REFERENCES rate.items(id) ON DELETE SET NULL,
  identifier_type        text NOT NULL,
  identifier_value       text NOT NULL,
  normalized_value       text NOT NULL,
  market_code            text NULL,
  gs1_prefix_country     text NULL,
  country_of_origin      text NULL,
  authorized_distributor text NULL,
  provenance             text NOT NULL DEFAULT 'open_catalog',
  source_url             text NULL,
  verified_at            timestamptz NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_identifiers_type_check CHECK (
    identifier_type IN (
      'ean13',
      'ean8',
      'upc_a',
      'gtin14',
      'jan',
      'brand_mpn',
      'sku',
      'market_code'
    )
  ),
  CONSTRAINT product_identifiers_value_check CHECK (
    char_length(btrim(identifier_value)) BETWEEN 1 AND 128
  ),
  CONSTRAINT product_identifiers_normalized_value_check CHECK (
    char_length(btrim(normalized_value)) BETWEEN 1 AND 128
    AND (
      identifier_type NOT IN ('ean13', 'ean8', 'upc_a', 'gtin14', 'jan')
      OR normalized_value ~ '^[0-9]{8,14}$'
    )
  ),
  CONSTRAINT product_identifiers_market_code_check CHECK (
    market_code IS NULL OR char_length(btrim(market_code)) BETWEEN 1 AND 32
  ),
  CONSTRAINT product_identifiers_gs1_prefix_country_check CHECK (
    gs1_prefix_country IS NULL OR char_length(btrim(gs1_prefix_country)) BETWEEN 2 AND 64
  ),
  CONSTRAINT product_identifiers_country_of_origin_check CHECK (
    country_of_origin IS NULL OR char_length(btrim(country_of_origin)) BETWEEN 2 AND 64
  ),
  CONSTRAINT product_identifiers_authorized_distributor_check CHECK (
    authorized_distributor IS NULL OR char_length(btrim(authorized_distributor)) BETWEEN 1 AND 200
  ),
  CONSTRAINT product_identifiers_provenance_check CHECK (
    provenance IN (
      'brand_official',
      'authorized_distributor',
      'regulatory_registry',
      'open_catalog',
      'community_verified'
    )
  ),
  CONSTRAINT product_identifiers_source_url_check CHECK (
    source_url IS NULL
    OR (char_length(source_url) <= 1000 AND source_url ~* '^https?://')
  ),
  CONSTRAINT uq_rate_product_identifiers_master_type_val UNIQUE (
    master_product_id,
    identifier_type,
    normalized_value
  )
);

CREATE INDEX IF NOT EXISTS idx_rate_product_identifiers_type_val
  ON rate.product_identifiers (identifier_type, normalized_value);

CREATE INDEX IF NOT EXISTS idx_rate_product_identifiers_normalized_val
  ON rate.product_identifiers (normalized_value);

CREATE INDEX IF NOT EXISTS idx_rate_product_identifiers_master_id
  ON rate.product_identifiers (master_product_id);

CREATE INDEX IF NOT EXISTS idx_rate_product_identifiers_item_id
  ON rate.product_identifiers (item_id)
  WHERE item_id IS NOT NULL;

-- =============================================================================
-- 2. Table `rate.product_certifications`
-- =============================================================================

CREATE TABLE IF NOT EXISTS rate.product_certifications (
  id                            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_product_id             uuid NULL REFERENCES rate.master_products(id) ON DELETE CASCADE,
  item_id                       uuid NULL REFERENCES rate.items(id) ON DELETE CASCADE,
  cert_type                     text NOT NULL,
  cert_number                   text NOT NULL,
  issuing_authority             text NOT NULL,
  holder_name                   text NULL,
  holder_business_id            uuid NULL,
  issued_at                     date NULL,
  expires_at                    date NULL,
  vietnamese_sub_label_required boolean NOT NULL DEFAULT false,
  official_lookup_url           text NULL,
  verification_status           text NOT NULL DEFAULT 'format_valid',
  provenance                    text NOT NULL DEFAULT 'open_catalog',
  notes                         text NULL,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_certifications_anchor_check CHECK (
    master_product_id IS NOT NULL OR item_id IS NOT NULL
  ),
  CONSTRAINT product_certifications_type_check CHECK (
    cert_type IN (
      'vn_attp_dksp',
      'vn_attp_self_decl',
      'vn_cbmp',
      'vn_cr_ict',
      'vn_energy_label',
      'vn_medical_device',
      'vn_import_permit',
      'co_cq',
      'gmp_haccp_iso',
      'other'
    )
  ),
  CONSTRAINT product_certifications_cert_number_check CHECK (
    char_length(btrim(cert_number)) BETWEEN 1 AND 128
  ),
  CONSTRAINT product_certifications_issuing_authority_check CHECK (
    char_length(btrim(issuing_authority)) BETWEEN 1 AND 200
  ),
  CONSTRAINT product_certifications_holder_name_check CHECK (
    holder_name IS NULL OR char_length(btrim(holder_name)) BETWEEN 1 AND 200
  ),
  CONSTRAINT product_certifications_dates_check CHECK (
    issued_at IS NULL OR expires_at IS NULL OR expires_at >= issued_at
  ),
  CONSTRAINT product_certifications_official_lookup_url_check CHECK (
    official_lookup_url IS NULL
    OR (char_length(official_lookup_url) <= 1000 AND official_lookup_url ~* '^https?://')
  ),
  CONSTRAINT product_certifications_verification_status_check CHECK (
    verification_status IN (
      'format_valid',
      'authority_matched',
      'brand_attested',
      'expired',
      'revoked'
    )
  ),
  CONSTRAINT product_certifications_provenance_check CHECK (
    provenance IN (
      'brand_official',
      'authorized_distributor',
      'regulatory_registry',
      'open_catalog',
      'community_verified'
    )
  ),
  CONSTRAINT product_certifications_notes_check CHECK (
    notes IS NULL OR char_length(notes) <= 1000
  )
);

-- Conditional FK to rate.businesses(id) when present in the target schema.
DO $add_cert_business_fk$
BEGIN
  IF to_regclass('rate.businesses') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'rate'
         AND t.relname = 'product_certifications'
         AND c.conname = 'product_certifications_holder_business_id_fkey'
     ) THEN
    ALTER TABLE rate.product_certifications
      ADD CONSTRAINT product_certifications_holder_business_id_fkey
      FOREIGN KEY (holder_business_id)
      REFERENCES rate.businesses(id)
      ON DELETE SET NULL;
  END IF;
END
$add_cert_business_fk$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_product_certifications_anchor_type_num
  ON rate.product_certifications (
    COALESCE(master_product_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(item_id, '00000000-0000-0000-0000-000000000000'::uuid),
    cert_type,
    upper(trim(cert_number))
  );

CREATE INDEX IF NOT EXISTS idx_rate_product_certifications_master_id
  ON rate.product_certifications (master_product_id)
  WHERE master_product_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rate_product_certifications_item_id
  ON rate.product_certifications (item_id)
  WHERE item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rate_product_certifications_holder_business_id
  ON rate.product_certifications (holder_business_id)
  WHERE holder_business_id IS NOT NULL;

-- =============================================================================
-- 3. Timestamp Guard Trigger Function
-- =============================================================================

CREATE OR REPLACE FUNCTION rate.product_origin_tables_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.created_at := OLD.created_at;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION rate.product_origin_tables_guard()
  FROM PUBLIC, anon, authenticated, service_role;

DO $revoke_guard_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.product_origin_tables_guard() FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.product_origin_tables_guard() FROM rate_worker;
  END IF;
END
$revoke_guard_extra_roles$;

DROP TRIGGER IF EXISTS trg_product_identifiers_guard ON rate.product_identifiers;
CREATE TRIGGER trg_product_identifiers_guard
  BEFORE UPDATE ON rate.product_identifiers
  FOR EACH ROW
  EXECUTE FUNCTION rate.product_origin_tables_guard();

DROP TRIGGER IF EXISTS trg_product_certifications_guard ON rate.product_certifications;
CREATE TRIGGER trg_product_certifications_guard
  BEFORE UPDATE ON rate.product_certifications
  FOR EACH ROW
  EXECUTE FUNCTION rate.product_origin_tables_guard();

-- =============================================================================
-- 4. Row Level Security & Least-Privilege Grants
-- =============================================================================

ALTER TABLE rate.product_identifiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate.product_certifications ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE rate.product_identifiers, rate.product_certifications
  FROM PUBLIC, anon, authenticated;

DO $revoke_tables_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON TABLE rate.product_identifiers, rate.product_certifications FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON TABLE rate.product_identifiers, rate.product_certifications FROM rate_worker;
  END IF;
END
$revoke_tables_extra_roles$;

GRANT SELECT ON TABLE rate.product_identifiers, rate.product_certifications
  TO anon, authenticated;

GRANT ALL ON TABLE rate.product_identifiers, rate.product_certifications
  TO service_role;

DROP POLICY IF EXISTS "Public reads product_identifiers" ON rate.product_identifiers;
CREATE POLICY "Public reads product_identifiers"
  ON rate.product_identifiers
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Service role manages product_identifiers" ON rate.product_identifiers;
CREATE POLICY "Service role manages product_identifiers"
  ON rate.product_identifiers
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Public reads product_certifications" ON rate.product_certifications;
CREATE POLICY "Public reads product_certifications"
  ON rate.product_certifications
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Service role manages product_certifications" ON rate.product_certifications;
CREATE POLICY "Service role manages product_certifications"
  ON rate.product_certifications
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- =============================================================================
-- 5. Post-Condition Verification
-- =============================================================================

DO $verify$
DECLARE
  v_table         text;
  v_rls_enabled   boolean;
  v_idx           text;
  v_role_oid      oid;
  v_anon_oid      oid := pg_catalog.to_regrole('anon');
  v_auth_user_oid oid := pg_catalog.to_regrole('authenticated');
  v_auth_oid      oid := pg_catalog.to_regrole('authenticator');
  v_worker_oid    oid := pg_catalog.to_regrole('rate_worker');
  v_service_oid   oid := pg_catalog.to_regrole('service_role');
  v_guard_oid     regprocedure := 'rate.product_origin_tables_guard()'::regprocedure;
BEGIN
  -- Verify RLS is enabled on both tables
  FOREACH v_table IN ARRAY ARRAY['product_identifiers', 'product_certifications'] LOOP
    SELECT c.relrowsecurity INTO v_rls_enabled
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'rate'
      AND c.relname = v_table;

    IF v_rls_enabled IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'RLS must be enabled on rate.%', v_table;
    END IF;
  END LOOP;

  -- Verify expected indexes exist
  FOREACH v_idx IN ARRAY ARRAY[
    'uq_rate_product_identifiers_master_type_val',
    'idx_rate_product_identifiers_type_val',
    'idx_rate_product_identifiers_normalized_val',
    'idx_rate_product_identifiers_master_id',
    'idx_rate_product_identifiers_item_id',
    'uq_rate_product_certifications_anchor_type_num',
    'idx_rate_product_certifications_master_id',
    'idx_rate_product_certifications_item_id',
    'idx_rate_product_certifications_holder_business_id'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_indexes
      WHERE schemaname = 'rate'
        AND indexname = v_idx
    ) THEN
      RAISE EXCEPTION 'Missing expected index rate.%', v_idx;
    END IF;
  END LOOP;

  -- Verify conditional FK to rate.businesses when present
  IF to_regclass('rate.businesses') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'rate'
         AND t.relname = 'product_certifications'
         AND c.conname = 'product_certifications_holder_business_id_fkey'
     ) THEN
    RAISE EXCEPTION 'Missing expected FK product_certifications_holder_business_id_fkey';
  END IF;

  -- Verify zero EXECUTE on trigger function for runtime roles
  FOREACH v_role_oid IN ARRAY ARRAY[v_anon_oid, v_auth_user_oid, v_auth_oid, v_worker_oid, v_service_oid] LOOP
    IF v_role_oid IS NOT NULL
       AND pg_catalog.has_function_privilege(v_role_oid, v_guard_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'Role % must not have EXECUTE on rate.product_origin_tables_guard()', v_role_oid::regrole;
    END IF;
  END LOOP;

  -- Verify zero authenticator/rate_worker privileges on both tables
  FOREACH v_role_oid IN ARRAY ARRAY[v_auth_oid, v_worker_oid] LOOP
    IF v_role_oid IS NOT NULL THEN
      FOREACH v_table IN ARRAY ARRAY['rate.product_identifiers', 'rate.product_certifications'] LOOP
        IF pg_catalog.has_table_privilege(v_role_oid, v_table, 'SELECT')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'INSERT')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'UPDATE')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'DELETE') THEN
          RAISE EXCEPTION 'Role % must not have table privileges on %', v_role_oid::regrole, v_table;
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  -- Verify anon & authenticated have SELECT only (zero writes)
  FOREACH v_role_oid IN ARRAY ARRAY[v_anon_oid, v_auth_user_oid] LOOP
    IF v_role_oid IS NOT NULL THEN
      FOREACH v_table IN ARRAY ARRAY['rate.product_identifiers', 'rate.product_certifications'] LOOP
        IF NOT pg_catalog.has_table_privilege(v_role_oid, v_table, 'SELECT') THEN
          RAISE EXCEPTION 'Role % must have SELECT on %', v_role_oid::regrole, v_table;
        END IF;
        IF pg_catalog.has_table_privilege(v_role_oid, v_table, 'INSERT')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'UPDATE')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'DELETE') THEN
          RAISE EXCEPTION 'Role % must not have write privileges on %', v_role_oid::regrole, v_table;
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  -- Verify service_role has full CRUD privileges
  IF v_service_oid IS NOT NULL THEN
    FOREACH v_table IN ARRAY ARRAY['rate.product_identifiers', 'rate.product_certifications'] LOOP
      IF NOT (
        pg_catalog.has_table_privilege(v_service_oid, v_table, 'SELECT')
        AND pg_catalog.has_table_privilege(v_service_oid, v_table, 'INSERT')
        AND pg_catalog.has_table_privilege(v_service_oid, v_table, 'UPDATE')
        AND pg_catalog.has_table_privilege(v_service_oid, v_table, 'DELETE')
      ) THEN
        RAISE EXCEPTION 'service_role must have full privileges on %', v_table;
      END IF;
    END LOOP;
  END IF;
END
$verify$;

COMMIT;
