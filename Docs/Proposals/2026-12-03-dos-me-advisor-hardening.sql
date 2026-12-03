-- PROPOSAL (not a migration). DOS/Rate#2514: Supabase advisor hardening for the `rate` schema.
-- Target ledger: DOS-Me/supabase/migrations/ (preview, then beta, then prod). Zero DDL on the shared
-- prod Supabase from DOS/Rate (AGENTS.md 0.1). Idempotent: safe to run twice, and every step
-- skips an object that is not there (the replay stack does not hold the prod-only objects).
--
-- A. multiple_permissive_policies (10 tables): the "Public can view ..." policies apply to the role
--    PUBLIC, so `rate_worker` evaluates them next to its own SELECT policy. They are narrowed to
--    the two API roles that read through them. `rate_worker` keeps its own policy on every table,
--    so it loses no row; anon and authenticated see the same rows as before.
-- B. trigger functions: EXECUTE is revoked from PUBLIC, anon and authenticated (a trigger never
--    needs it at fire time; the privilege is checked only at CREATE TRIGGER), and the prod-only
--    `fn_sync_master_product_stats` gets a fixed search_path (its body is schema-qualified).
-- C. duplicate_index: `idx_master_products_specs_gin` is identical to `idx_master_products_specs`.
--
-- Not in this file, accepted with a reason: see 2026-12-03-supabase-advisors-rate-audit.md.

BEGIN;

-- A. Narrow the public read policies to the API roles.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('categories',      'Public can view categories'),
      ('items',           'Public can view published items'),
      ('master_products', 'Public can view master_products'),
      ('merchants',       'Public can view merchants'),
      ('price_history',   'Public can view price_history'),
      ('product_points',  'Public can view product_points'),
      ('products',        'Public can view products'),
      ('review_analysis', 'Public can view review_analysis'),
      ('review_flags',    'Public can view review_flags'),
      ('reviews',         'Public can view reviews')
    ) AS v(table_name, policy_name)
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'rate' AND tablename = r.table_name AND policyname = r.policy_name
    ) THEN
      EXECUTE format('ALTER POLICY %I ON rate.%I TO anon, authenticated', r.policy_name, r.table_name);
    END IF;
  END LOOP;
END
$$;

-- B. Trigger functions are not an API.
DO $$
BEGIN
  IF to_regprocedure('rate.review_votes_after_change()') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION rate.review_votes_after_change() FROM PUBLIC, anon, authenticated;
  END IF;
  IF to_regprocedure('rate.fn_sync_master_product_stats()') IS NOT NULL THEN
    ALTER FUNCTION rate.fn_sync_master_product_stats() SET search_path = '';
    REVOKE EXECUTE ON FUNCTION rate.fn_sync_master_product_stats() FROM PUBLIC, anon, authenticated;
  END IF;
END
$$;

-- C. Drop the later of two identical indexes, only when its twin is there.
DO $$
BEGIN
  IF to_regclass('rate.idx_master_products_specs') IS NOT NULL
     AND to_regclass('rate.idx_master_products_specs_gin') IS NOT NULL THEN
    DROP INDEX rate.idx_master_products_specs_gin;
  END IF;
END
$$;

COMMIT;
