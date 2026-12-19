-- =============================================================================
-- Migration: 20270120360000_rate_product_attestations.sql
-- Purpose (Open-Core reference mirror for DOS/Rate#4358, Phase 3 Option A):
--   Product Origin Verification Phase 3 DOS Chain EAS schema in schema `rate`:
--   1. Table `rate.product_attestations`: immutable SKU-level DOS Chain EAS
--      attestation proofs anchored to `rate.master_products(id)`. Stores the
--      exact RFC 8785 (JCS) canonical evidence UTF-8 bytes verbatim alongside
--      the SHA-256 `evidence_bundle_hash` and off-chain revocation metadata
--      (`superseded` vs `regulatory_revoked`). Never stores PII, IMEI, personal
--      serial numbers, or 12-digit personal/household MSTs (citizen CCCDs).
--   2. Table `rate.product_attestation_revocation_outbox`: durable retry queue
--      for on-chain `DOSAttester.revoke()` calls (including while `DOSAttester`
--      is paused or when a supersede revocation needs retry).
--   3. Guard triggers enforcing immutability of proof columns and timestamp
--      hygiene (`created_at` preserved, `updated_at = now()`).
--   4. Strict RLS and least-privilege grants: public read-only SELECT on
--      `rate.product_attestations` for `anon` and `authenticated`;
--      `rate.product_attestation_revocation_outbox` locked strictly to
--      `service_role`; all writes `service_role` only; zero privileges for
--      `PUBLIC`, `authenticator`, and `rate_worker`.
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
--   DROP TRIGGER IF EXISTS trg_product_attestation_revocation_outbox_guard ON rate.product_attestation_revocation_outbox;
--   DROP TRIGGER IF EXISTS trg_product_attestations_delete_guard ON rate.product_attestations;
--   DROP TRIGGER IF EXISTS trg_product_attestations_guard ON rate.product_attestations;
--   DROP FUNCTION IF EXISTS rate.product_attestation_outbox_guard();
--   DROP FUNCTION IF EXISTS rate.product_attestations_delete_guard();
--   DROP FUNCTION IF EXISTS rate.product_attestations_guard();
--   DROP TABLE IF EXISTS rate.product_attestation_revocation_outbox;
--   DROP TABLE IF EXISTS rate.product_attestations;
--   COMMIT;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- =============================================================================
-- 1. Table `rate.product_attestations`
-- =============================================================================

CREATE TABLE IF NOT EXISTS rate.product_attestations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_product_id    uuid NOT NULL REFERENCES rate.master_products(id) ON DELETE RESTRICT,
  chain_id             integer NOT NULL,
  schema_uid           text NOT NULL,
  attestation_uid      text NOT NULL,
  evidence_bundle_hash text NOT NULL,
  canonical_jcs_bytes  text NOT NULL,
  tx_hash              text NOT NULL,
  verifier_tier        smallint NOT NULL,
  active_cert_count    smallint NOT NULL,
  status               text NOT NULL DEFAULT 'active',
  revoked_at           timestamptz NULL,
  revocation_reason    text NULL,
  superseded_by_uid    text NULL,
  expires_at           timestamptz NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_rate_product_attestations_chain_uid UNIQUE (chain_id, attestation_uid),
  CONSTRAINT uq_rate_product_attestations_identity UNIQUE (id, chain_id, attestation_uid, schema_uid),
  CONSTRAINT product_attestations_chain_id_check CHECK (
    chain_id IN (7979, 3939)
  ),
  CONSTRAINT product_attestations_schema_uid_check CHECK (
    schema_uid ~ '^0x[0-9a-f]{64}$'
  ),
  CONSTRAINT product_attestations_attestation_uid_check CHECK (
    attestation_uid ~ '^0x[0-9a-f]{64}$'
  ),
  CONSTRAINT product_attestations_evidence_bundle_hash_check CHECK (
    evidence_bundle_hash ~ '^0x[0-9a-f]{64}$'
  ),
  CONSTRAINT product_attestations_canonical_jcs_bytes_check CHECK (
    octet_length(canonical_jcs_bytes) BETWEEN 2 AND 262144
    AND left(canonical_jcs_bytes, 1) = '{'
    AND right(canonical_jcs_bytes, 1) = '}'
  ),
  CONSTRAINT product_attestations_tx_hash_check CHECK (
    tx_hash ~ '^0x[0-9a-f]{64}$'
  ),
  CONSTRAINT product_attestations_verifier_tier_check CHECK (
    verifier_tier IN (1, 2, 3)
  ),
  CONSTRAINT product_attestations_active_cert_count_check CHECK (
    active_cert_count BETWEEN 1 AND 255
  ),
  CONSTRAINT product_attestations_status_check CHECK (
    status IN ('active', 'superseded', 'regulatory_revoked', 'expired')
  ),
  CONSTRAINT product_attestations_revocation_reason_check CHECK (
    revocation_reason IS NULL
    OR revocation_reason IN ('superseded', 'regulatory_revoked')
  ),
  CONSTRAINT product_attestations_superseded_by_uid_check CHECK (
    superseded_by_uid IS NULL
    OR superseded_by_uid ~ '^0x[0-9a-f]{64}$'
  ),
  CONSTRAINT product_attestations_revocation_state_check CHECK (
    (
      status IN ('active', 'expired')
      AND revocation_reason IS NULL
      AND revoked_at IS NULL
      AND superseded_by_uid IS NULL
    )
    OR (
      status = 'superseded'
      AND revocation_reason = 'superseded'
      AND revoked_at IS NOT NULL
      AND superseded_by_uid IS NOT NULL
      AND superseded_by_uid <> attestation_uid
    )
    OR (
      status = 'regulatory_revoked'
      AND revocation_reason = 'regulatory_revoked'
      AND revoked_at IS NOT NULL
      AND superseded_by_uid IS NULL
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_rate_product_attestations_master_status
  ON rate.product_attestations (master_product_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rate_product_attestations_chain_schema
  ON rate.product_attestations (chain_id, schema_uid);

CREATE INDEX IF NOT EXISTS idx_rate_product_attestations_active_expires
  ON rate.product_attestations (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;

-- =============================================================================
-- 2. Table `rate.product_attestation_revocation_outbox`
-- =============================================================================

CREATE TABLE IF NOT EXISTS rate.product_attestation_revocation_outbox (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attestation_id     uuid NOT NULL,
  chain_id           integer NOT NULL,
  schema_uid         text NOT NULL,
  attestation_uid    text NOT NULL,
  revocation_reason  text NOT NULL,
  evidence_hash      text NULL,
  status             text NOT NULL DEFAULT 'pending',
  attempt_count      integer NOT NULL DEFAULT 0,
  next_attempt_at    timestamptz NOT NULL DEFAULT now(),
  last_error         text NULL,
  revocation_tx_hash text NULL,
  processed_at       timestamptz NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_attestation_outbox_attestation_fk
    FOREIGN KEY (attestation_id, chain_id, attestation_uid, schema_uid)
    REFERENCES rate.product_attestations(id, chain_id, attestation_uid, schema_uid)
    ON DELETE RESTRICT,
  CONSTRAINT product_attestation_outbox_chain_id_check CHECK (
    chain_id IN (7979, 3939)
  ),
  CONSTRAINT product_attestation_outbox_schema_uid_check CHECK (
    schema_uid ~ '^0x[0-9a-f]{64}$'
  ),
  CONSTRAINT product_attestation_outbox_attestation_uid_check CHECK (
    attestation_uid ~ '^0x[0-9a-f]{64}$'
  ),
  CONSTRAINT product_attestation_outbox_reason_check CHECK (
    revocation_reason IN ('superseded', 'regulatory_revoked')
  ),
  CONSTRAINT product_attestation_outbox_evidence_hash_check CHECK (
    evidence_hash IS NULL OR evidence_hash ~ '^0x[0-9a-f]{64}$'
  ),
  CONSTRAINT product_attestation_outbox_status_check CHECK (
    status IN ('pending', 'processing', 'completed', 'failed')
  ),
  CONSTRAINT product_attestation_outbox_attempt_count_check CHECK (
    attempt_count >= 0
  ),
  CONSTRAINT product_attestation_outbox_last_error_check CHECK (
    last_error IS NULL OR char_length(last_error) <= 1000
  ),
  CONSTRAINT product_attestation_outbox_tx_hash_check CHECK (
    revocation_tx_hash IS NULL OR revocation_tx_hash ~ '^0x[0-9a-f]{64}$'
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_product_attestation_outbox_inflight_chain_uid
  ON rate.product_attestation_revocation_outbox (chain_id, attestation_uid)
  WHERE status IN ('pending', 'processing');

CREATE INDEX IF NOT EXISTS idx_rate_product_attestation_outbox_poll
  ON rate.product_attestation_revocation_outbox (status, next_attempt_at)
  WHERE status IN ('pending', 'processing');

CREATE INDEX IF NOT EXISTS idx_rate_product_attestation_outbox_attestation_id
  ON rate.product_attestation_revocation_outbox (attestation_id);

-- =============================================================================
-- 3. Immutability & Timestamp Guard Trigger Functions
-- =============================================================================

CREATE OR REPLACE FUNCTION rate.product_attestations_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.master_product_id IS DISTINCT FROM OLD.master_product_id
       OR NEW.chain_id IS DISTINCT FROM OLD.chain_id
       OR NEW.schema_uid IS DISTINCT FROM OLD.schema_uid
       OR NEW.attestation_uid IS DISTINCT FROM OLD.attestation_uid
       OR NEW.evidence_bundle_hash IS DISTINCT FROM OLD.evidence_bundle_hash
       OR NEW.canonical_jcs_bytes IS DISTINCT FROM OLD.canonical_jcs_bytes
       OR NEW.tx_hash IS DISTINCT FROM OLD.tx_hash
       OR NEW.verifier_tier IS DISTINCT FROM OLD.verifier_tier
       OR NEW.active_cert_count IS DISTINCT FROM OLD.active_cert_count
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
      RAISE EXCEPTION 'Immutable attestation proof columns on rate.product_attestations cannot be modified';
    END IF;
    IF OLD.status IN ('superseded', 'regulatory_revoked')
       AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'Terminal revocation status % on rate.product_attestations cannot be changed', OLD.status;
    END IF;
    IF OLD.status = 'expired'
       AND NEW.status = 'active' THEN
      RAISE EXCEPTION 'Expired attestation on rate.product_attestations cannot transition back to active';
    END IF;
    IF OLD.revoked_at IS NOT NULL
       AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
      RAISE EXCEPTION 'revoked_at on rate.product_attestations cannot be modified once set';
    END IF;
    IF OLD.superseded_by_uid IS NOT NULL
       AND NEW.superseded_by_uid IS DISTINCT FROM OLD.superseded_by_uid THEN
      RAISE EXCEPTION 'superseded_by_uid on rate.product_attestations cannot be modified once set';
    END IF;
  END IF;

  IF NEW.superseded_by_uid IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
       FROM rate.product_attestations p
       WHERE p.chain_id = NEW.chain_id
         AND p.attestation_uid = NEW.superseded_by_uid
         AND p.schema_uid = NEW.schema_uid
         AND p.master_product_id = NEW.master_product_id
     ) THEN
    RAISE EXCEPTION 'superseded_by_uid % must reference an existing attestation for master_product_id % on chain_id % and schema_uid %',
      NEW.superseded_by_uid, NEW.master_product_id, NEW.chain_id, NEW.schema_uid;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    NEW.created_at := OLD.created_at;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION rate.product_attestations_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Rows on rate.product_attestations are immutable audit proofs and cannot be deleted';
END;
$$;

CREATE OR REPLACE FUNCTION rate.product_attestation_outbox_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.attestation_id IS DISTINCT FROM OLD.attestation_id
     OR NEW.chain_id IS DISTINCT FROM OLD.chain_id
     OR NEW.schema_uid IS DISTINCT FROM OLD.schema_uid
     OR NEW.attestation_uid IS DISTINCT FROM OLD.attestation_uid THEN
    RAISE EXCEPTION 'Immutable target columns on rate.product_attestation_revocation_outbox cannot be modified';
  END IF;
  IF OLD.status = 'completed'
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Completed revocation outbox job on rate.product_attestation_revocation_outbox cannot change status';
  END IF;
  IF OLD.revocation_tx_hash IS NOT NULL
     AND NEW.revocation_tx_hash IS DISTINCT FROM OLD.revocation_tx_hash THEN
    RAISE EXCEPTION 'revocation_tx_hash on rate.product_attestation_revocation_outbox cannot be modified once set';
  END IF;
  IF OLD.processed_at IS NOT NULL
     AND NEW.processed_at IS DISTINCT FROM OLD.processed_at THEN
    RAISE EXCEPTION 'processed_at on rate.product_attestation_revocation_outbox cannot be modified once set';
  END IF;
  NEW.created_at := OLD.created_at;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION rate.product_attestations_guard()
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION rate.product_attestations_delete_guard()
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION rate.product_attestation_outbox_guard()
  FROM PUBLIC, anon, authenticated, service_role;

DO $revoke_attestation_guard_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.product_attestations_guard() FROM authenticator;
    REVOKE ALL ON FUNCTION rate.product_attestations_delete_guard() FROM authenticator;
    REVOKE ALL ON FUNCTION rate.product_attestation_outbox_guard() FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION rate.product_attestations_guard() FROM rate_worker;
    REVOKE ALL ON FUNCTION rate.product_attestations_delete_guard() FROM rate_worker;
    REVOKE ALL ON FUNCTION rate.product_attestation_outbox_guard() FROM rate_worker;
  END IF;
END
$revoke_attestation_guard_extra_roles$;

DROP TRIGGER IF EXISTS trg_product_attestations_guard ON rate.product_attestations;
CREATE TRIGGER trg_product_attestations_guard
  BEFORE INSERT OR UPDATE ON rate.product_attestations
  FOR EACH ROW
  EXECUTE FUNCTION rate.product_attestations_guard();

DROP TRIGGER IF EXISTS trg_product_attestations_delete_guard ON rate.product_attestations;
CREATE TRIGGER trg_product_attestations_delete_guard
  BEFORE DELETE ON rate.product_attestations
  FOR EACH ROW
  EXECUTE FUNCTION rate.product_attestations_delete_guard();

DROP TRIGGER IF EXISTS trg_product_attestation_revocation_outbox_guard ON rate.product_attestation_revocation_outbox;
CREATE TRIGGER trg_product_attestation_revocation_outbox_guard
  BEFORE UPDATE ON rate.product_attestation_revocation_outbox
  FOR EACH ROW
  EXECUTE FUNCTION rate.product_attestation_outbox_guard();

-- =============================================================================
-- 4. Row Level Security & Least-Privilege Grants
-- =============================================================================

ALTER TABLE rate.product_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate.product_attestation_revocation_outbox ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  rate.product_attestations,
  rate.product_attestation_revocation_outbox
  FROM PUBLIC, anon, authenticated;

DO $revoke_attestation_tables_extra_roles$
BEGIN
  IF pg_catalog.to_regrole('authenticator') IS NOT NULL THEN
    REVOKE ALL ON TABLE
      rate.product_attestations,
      rate.product_attestation_revocation_outbox
      FROM authenticator;
  END IF;
  IF pg_catalog.to_regrole('rate_worker') IS NOT NULL THEN
    REVOKE ALL ON TABLE
      rate.product_attestations,
      rate.product_attestation_revocation_outbox
      FROM rate_worker;
  END IF;
END
$revoke_attestation_tables_extra_roles$;

-- Public read-only SELECT on non-PII verified catalog proofs only.
GRANT SELECT ON TABLE rate.product_attestations
  TO anon, authenticated;

-- All writes and revocation outbox access strictly restricted to service_role.
GRANT ALL ON TABLE
  rate.product_attestations,
  rate.product_attestation_revocation_outbox
  TO service_role;

DROP POLICY IF EXISTS "Public reads product_attestations" ON rate.product_attestations;
CREATE POLICY "Public reads product_attestations"
  ON rate.product_attestations
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Service role manages product_attestations" ON rate.product_attestations;
CREATE POLICY "Service role manages product_attestations"
  ON rate.product_attestations
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role manages product_attestation_revocation_outbox" ON rate.product_attestation_revocation_outbox;
CREATE POLICY "Service role manages product_attestation_revocation_outbox"
  ON rate.product_attestation_revocation_outbox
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
  v_fn_oid        regprocedure;
  v_anon_oid      oid := pg_catalog.to_regrole('anon');
  v_auth_user_oid oid := pg_catalog.to_regrole('authenticated');
  v_auth_oid      oid := pg_catalog.to_regrole('authenticator');
  v_worker_oid    oid := pg_catalog.to_regrole('rate_worker');
  v_service_oid   oid := pg_catalog.to_regrole('service_role');
BEGIN
  -- Verify RLS is enabled on both tables
  FOREACH v_table IN ARRAY ARRAY['product_attestations', 'product_attestation_revocation_outbox'] LOOP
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
    'uq_rate_product_attestations_chain_uid',
    'uq_rate_product_attestations_identity',
    'idx_rate_product_attestations_master_status',
    'idx_rate_product_attestations_chain_schema',
    'idx_rate_product_attestations_active_expires',
    'uq_rate_product_attestation_outbox_inflight_chain_uid',
    'idx_rate_product_attestation_outbox_poll',
    'idx_rate_product_attestation_outbox_attestation_id'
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

  -- Verify trg_product_attestations_guard fires on BEFORE INSERT OR UPDATE
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'rate'
      AND c.relname = 'product_attestations'
      AND t.tgname = 'trg_product_attestations_guard'
      AND NOT t.tgisinternal
      AND (t.tgtype & 2) <> 0
      AND (t.tgtype & 4) <> 0
      AND (t.tgtype & 16) <> 0
  ) THEN
    RAISE EXCEPTION 'Trigger trg_product_attestations_guard must fire on BEFORE INSERT OR UPDATE';
  END IF;

  -- Verify zero EXECUTE on trigger functions for runtime roles
  FOREACH v_fn_oid IN ARRAY ARRAY[
    'rate.product_attestations_guard()'::regprocedure,
    'rate.product_attestations_delete_guard()'::regprocedure,
    'rate.product_attestation_outbox_guard()'::regprocedure
  ] LOOP
    FOREACH v_role_oid IN ARRAY ARRAY[v_anon_oid, v_auth_user_oid, v_auth_oid, v_worker_oid, v_service_oid] LOOP
      IF v_role_oid IS NOT NULL
         AND pg_catalog.has_function_privilege(v_role_oid, v_fn_oid, 'EXECUTE') THEN
        RAISE EXCEPTION 'Role % must not have EXECUTE on %', v_role_oid::regrole, v_fn_oid;
      END IF;
    END LOOP;
  END LOOP;

  -- Verify zero authenticator/rate_worker privileges on both tables
  FOREACH v_role_oid IN ARRAY ARRAY[v_auth_oid, v_worker_oid] LOOP
    IF v_role_oid IS NOT NULL THEN
      FOREACH v_table IN ARRAY ARRAY['rate.product_attestations', 'rate.product_attestation_revocation_outbox'] LOOP
        IF pg_catalog.has_table_privilege(v_role_oid, v_table, 'SELECT')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'INSERT')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'UPDATE')
           OR pg_catalog.has_table_privilege(v_role_oid, v_table, 'DELETE') THEN
          RAISE EXCEPTION 'Role % must not have table privileges on %', v_role_oid::regrole, v_table;
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  -- Verify anon & authenticated have SELECT only on product_attestations and zero privileges on outbox
  FOREACH v_role_oid IN ARRAY ARRAY[v_anon_oid, v_auth_user_oid] LOOP
    IF v_role_oid IS NOT NULL THEN
      IF NOT pg_catalog.has_table_privilege(v_role_oid, 'rate.product_attestations', 'SELECT') THEN
        RAISE EXCEPTION 'Role % must have SELECT on rate.product_attestations', v_role_oid::regrole;
      END IF;
      IF pg_catalog.has_table_privilege(v_role_oid, 'rate.product_attestations', 'INSERT')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.product_attestations', 'UPDATE')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.product_attestations', 'DELETE') THEN
        RAISE EXCEPTION 'Role % must not have write privileges on rate.product_attestations', v_role_oid::regrole;
      END IF;
      IF pg_catalog.has_table_privilege(v_role_oid, 'rate.product_attestation_revocation_outbox', 'SELECT')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.product_attestation_revocation_outbox', 'INSERT')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.product_attestation_revocation_outbox', 'UPDATE')
         OR pg_catalog.has_table_privilege(v_role_oid, 'rate.product_attestation_revocation_outbox', 'DELETE') THEN
        RAISE EXCEPTION 'Role % must have zero privileges on rate.product_attestation_revocation_outbox', v_role_oid::regrole;
      END IF;
    END IF;
  END LOOP;

  -- Verify service_role has full CRUD privileges on both tables
  IF v_service_oid IS NOT NULL THEN
    FOREACH v_table IN ARRAY ARRAY['rate.product_attestations', 'rate.product_attestation_revocation_outbox'] LOOP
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
