-- VERIFY 2026-12-03-dos-me-advisor-hardening.sql (DOS/Rate#2514).
-- Read-only. After the migration V1 to V4 return 0; after the rollback V1 to V4 return their
-- "before" counts (V1 = policies that exist among the ten, V2 = 2, V3 = 2 when the prod-only
-- function exists, V4 = 1), which is how the replay test proves the rollback.

-- V1 a "Public can view ..." policy still on the role PUBLIC; expect 0
SELECT count(*) FROM pg_policies
WHERE schemaname = 'rate'
  AND policyname IN (
    'Public can view categories', 'Public can view published items',
    'Public can view master_products', 'Public can view merchants',
    'Public can view price_history', 'Public can view product_points',
    'Public can view products', 'Public can view review_analysis',
    'Public can view review_flags', 'Public can view reviews')
  AND roles @> ARRAY['public']::name[];

-- V2 a trigger function executable by PUBLIC, anon or authenticated; expect 0
SELECT count(*) FROM (VALUES
  ('rate.review_votes_after_change()'), ('rate.fn_sync_master_product_stats()')
) AS f(sig), (VALUES ('public'), ('anon'), ('authenticated')) AS r(role_name)
WHERE to_regprocedure(f.sig) IS NOT NULL
  AND has_function_privilege(r.role_name, to_regprocedure(f.sig), 'EXECUTE');

-- V3 fn_sync_master_product_stats without a fixed search_path; expect 0
SELECT count(*) FROM pg_proc
WHERE oid = to_regprocedure('rate.fn_sync_master_product_stats()')
  AND NOT (coalesce(proconfig, '{}') && ARRAY['search_path=""', 'search_path=']);

-- V4 the duplicate index is still there next to its twin; expect 0
SELECT count(*) FROM (SELECT 1) x
WHERE to_regclass('rate.idx_master_products_specs') IS NOT NULL
  AND to_regclass('rate.idx_master_products_specs_gin') IS NOT NULL;

-- V5 the twin that stays exists and its triggers still exist; expect 0
SELECT count(*) FROM (SELECT 1) x
WHERE to_regclass('rate.idx_master_products_specs') IS NULL
   OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_review_votes_after_change');

-- V6 every table with a narrowed policy keeps a SELECT policy for rate_worker; expect 0
SELECT count(*) FROM (VALUES
  ('categories'), ('items'), ('master_products'), ('merchants'), ('price_history'),
  ('product_points'), ('products'), ('review_analysis'), ('review_flags'), ('reviews')
) AS t(table_name)
WHERE to_regclass('rate.' || t.table_name) IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM pg_policies p
    WHERE p.schemaname = 'rate' AND p.tablename = t.table_name
      AND p.cmd IN ('SELECT', 'ALL') AND p.roles @> ARRAY['rate_worker']::name[]);
