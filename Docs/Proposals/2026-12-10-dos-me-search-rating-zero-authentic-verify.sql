-- VERIFY the PROPOSAL 2026-12-10-dos-me-search-rating-zero-authentic.sql (DOS/Rate#3525). Read-only.
-- Run after the migration on preview, beta and production. Every check returns 0.

-- V1 both functions are plpgsql, invoker-rights, search_path '' and custom plans; expect 0
SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'rate' AND p.proname IN ('search_master_products', 'search_items_v1')
  AND NOT (
    p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
    AND NOT p.prosecdef
    AND p.provolatile = 's'
    AND p.proconfig @> ARRAY['search_path=""', 'plan_cache_mode=force_custom_plan']
  );

-- V2 every average_rating branch reads the review counts (1 in the master function, 2 in the item one); expect 0
SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'rate'
  AND (
    (p.proname = 'search_master_products'
      AND (length(p.prosrc) - length(replace(p.prosrc, 'authentic_review_count, 1) > 0', ''))) / length('authentic_review_count, 1) > 0') <> 1)
    OR (p.proname = 'search_items_v1'
      AND (length(p.prosrc) - length(replace(p.prosrc, 'authentic_review_count, 1) > 0', ''))) / length('authentic_review_count, 1) > 0') <> 2)
  );

-- V3 anon, authenticated and service_role can still call both; expect 0
SELECT count(*) FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r(role)
CROSS JOIN unnest(ARRAY[
  'rate.search_master_products(uuid, text[], text, numeric, numeric, numeric, integer[], integer[], integer, integer, integer, boolean, boolean, numeric, text, integer, integer)',
  'rate.search_items_v1(uuid, text[], text, numeric, numeric, numeric, integer[], boolean, text, integer, integer, text)'
]) AS f(sig)
WHERE NOT has_function_privilege(r.role, f.sig, 'EXECUTE');

-- V4 a minimum rating never returns a master whose only rating is an average with no review behind it; expect 0
SELECT count(*) FROM rate.search_master_products(p_min_rating => 0.1, p_limit => 500) s
WHERE NOT COALESCE(s.rating_score > 0 AND s.rating_score <= 5, false)
  AND NOT COALESCE(s.user_rating_weighted > 0 AND s.user_rating_weighted <= 100, false)
  AND (s.total_reviews IS NULL OR s.total_reviews <= 0 OR s.authentic_review_count = 0);

-- V5 the same for the Item search; expect 0
SELECT count(*) FROM rate.search_items_v1(p_min_rating => 0.1, p_limit => 200) s
WHERE NOT COALESCE(s.rating_score > 0 AND s.rating_score <= 5, false)
  AND NOT COALESCE(s.user_rating_weighted > 0 AND s.user_rating_weighted <= 100, false)
  AND (s.total_reviews IS NULL OR s.total_reviews <= 0 OR s.authentic_review_count = 0);
