-- PROPOSAL (not a migration). DOS/Rate#2531: an in-stock offer has no freshness limit.
-- Target ledger: DOS-Me/supabase/migrations/ (preview, then beta, then prod). Zero DDL on the shared
-- prod Supabase from DOS/Rate (AGENTS.md 0.1). Re-runnable: both statements are CREATE OR REPLACE.
-- Rationale, numbers and the decisions that stay open: 2026-12-03-offer-freshness-market-stats.md.
--
-- A. rate.refresh_master_market_stats: an `in_stock` crawl listing counts toward min_price,
--    max_price and merchant_count only while its `last_crawled_at` is at most 14 days old. The body
--    is the prod body read on 2026-12-03 with one added predicate; the 0.4 median bait rule is
--    untouched. A listing with no `last_crawled_at` still counts, the same as the web
--    (packages/shared-data/src/rules/offer-freshness.ts: an unknown age is not stale).
--    14 days is OFFER_STALE_AFTER_DAYS. The web's per-platform override map is empty today, so one
--    constant is exact. If that map ever gets an entry, this predicate must read the same value.
-- B. rate.refresh_stale_offer_market_stats: the stats above are written only when a listing row
--    changes (trg_products_sync_master_stats), and a listing that simply stops being crawled never
--    changes. This sweep recomputes every master that still has an in-stock listing past the limit.
--    It touches nothing when there is none (0 such listings on 2026-12-03). Scheduling it (pg_cron
--    or an importer job) is a DOS-Me decision and is not part of this file.

BEGIN;

-- A.
CREATE OR REPLACE FUNCTION rate.refresh_master_market_stats(p_master_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_item uuid;
BEGIN
  IF p_master_id IS NULL THEN
    RETURN;
  END IF;

  WITH priced AS (
    SELECT
      p.price_current AS price,
      COALESCE(NULLIF(p.price_max, 0), p.price_current) AS price_top,
      p.merchant_id,
      (pg_catalog.row_number() OVER (ORDER BY p.price_current, p.id) - 1)::INTEGER AS k,
      (pg_catalog.count(*) OVER ())::INTEGER AS m
    FROM rate.products p
    WHERE p.cluster_id = p_master_id
      AND p.origin = 'crawl'
      AND p.availability = 'in_stock'
      AND p.price_current > 0
      -- DOS/Rate#2531: an offer last observed more than 14 days ago is stale.
      AND (p.last_crawled_at IS NULL
           OR p.last_crawled_at > pg_catalog.now() - interval '14 days')
  ),
  judged AS (
    SELECT
      c.price,
      c.price_top,
      c.merchant_id,
      (c.m >= 3 AND c.price < 0.4 * r.price) AS implausible
    FROM priced c
    LEFT JOIN priced r
      ON r.k = CASE WHEN (c.m - 2) / 2 < c.k THEN (c.m - 2) / 2 ELSE (c.m - 2) / 2 + 1 END
  ),
  s AS (
    SELECT
      MIN(j.price) FILTER (WHERE NOT j.implausible) AS min_price,
      MAX(j.price_top) AS max_price,
      COUNT(DISTINCT j.merchant_id)::INTEGER AS merchant_count
    FROM judged j
  )
  UPDATE rate.master_products m
  SET min_price = s.min_price,
      max_price = s.max_price,
      merchant_count = s.merchant_count,
      updated_at = pg_catalog.now()
  FROM s
  WHERE m.id = p_master_id
    AND (m.min_price, m.max_price, m.merchant_count)
      IS DISTINCT FROM (s.min_price, s.max_price, s.merchant_count);

  SELECT m.item_id INTO v_item FROM rate.master_products m WHERE m.id = p_master_id;
  IF v_item IS NOT NULL THEN
    PERFORM rate.refresh_item_stats(v_item);
  END IF;
END $function$;

-- B.
CREATE OR REPLACE FUNCTION rate.refresh_stale_offer_market_stats()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_master uuid;
  v_count integer := 0;
BEGIN
  FOR v_master IN
    SELECT DISTINCT p.cluster_id
    FROM rate.products p
    WHERE p.cluster_id IS NOT NULL
      AND p.origin = 'crawl'
      AND p.availability = 'in_stock'
      AND p.last_crawled_at IS NOT NULL
      AND p.last_crawled_at <= pg_catalog.now() - interval '14 days'
  LOOP
    PERFORM rate.refresh_master_market_stats(v_master);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END $function$;

REVOKE EXECUTE ON FUNCTION rate.refresh_stale_offer_market_stats() FROM PUBLIC, anon, authenticated;

COMMIT;
