-- ROLLBACK of 2026-12-03-dos-me-advisor-hardening.sql (DOS/Rate#2514). Re-runnable.
-- Restores the state read from prod on 2026-12-03: the public read policies on the role PUBLIC,
-- the two trigger functions executable by PUBLIC (the Postgres default), the original
-- search_path (none) on fn_sync_master_product_stats, and the second specs index.

BEGIN;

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
      EXECUTE format('ALTER POLICY %I ON rate.%I TO public', r.policy_name, r.table_name);
    END IF;
  END LOOP;
END
$$;

DO $$
BEGIN
  IF to_regprocedure('rate.review_votes_after_change()') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION rate.review_votes_after_change() TO PUBLIC;
  END IF;
  IF to_regprocedure('rate.fn_sync_master_product_stats()') IS NOT NULL THEN
    ALTER FUNCTION rate.fn_sync_master_product_stats() RESET search_path;
    GRANT EXECUTE ON FUNCTION rate.fn_sync_master_product_stats() TO PUBLIC;
  END IF;
END
$$;

DO $$
BEGIN
  IF to_regclass('rate.idx_master_products_specs') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_master_products_specs_gin
      ON rate.master_products USING gin (specifications jsonb_path_ops);
  END IF;
END
$$;

COMMIT;
