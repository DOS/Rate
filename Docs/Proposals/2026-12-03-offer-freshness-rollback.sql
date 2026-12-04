-- ROLLBACK of 2026-12-03-offer-freshness.sql (DOS/Rate#2531). Re-runnable.
-- Restores rate.refresh_master_market_stats to the prod body read on 2026-12-03 (no age test) and
-- drops the sweep. Stored stats are not rewritten here: the next write to each master's listings
-- recomputes them, or run `SELECT rate.refresh_master_market_stats(id) FROM rate.master_products`
-- for the masters the sweep had changed.

BEGIN;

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

DROP FUNCTION IF EXISTS rate.refresh_stale_offer_market_stats();

COMMIT;
