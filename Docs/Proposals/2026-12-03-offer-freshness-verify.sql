-- VERIFY 2026-12-03-offer-freshness.sql (DOS/Rate#2531), and the replay test of its rollback.
-- Run it on a replay or preview database, never on prod: it writes a fixture, but only inside a
-- transaction it rolls back. It needs at least one row in rate.merchants.
--
-- Fixture: one master with five in-stock crawl listings from five merchants:
--   2.6M last crawled 20 days ago (stale), 3.0M, 3.1M and 3.2M crawled 2 days ago, 3.3M never crawled.
--
--                         min_price   max_price   merchant_count   sweep (V2)
--   before the migration   2600000     3300000          5              (function absent)
--   after the migration    3000000     3300000          4              1
--   after the rollback     2600000     3300000          5              (function absent)
--
-- V1 is the fixture result: compare it with the row above for the state under test.
-- V2 is the sweep: it returns how many masters it recomputed.

BEGIN;

CREATE TEMP TABLE _fx (min_price numeric, max_price numeric, merchant_count integer, swept integer)
  ON COMMIT DROP;

DO $$
DECLARE
  v_master uuid := gen_random_uuid();
  v_ids uuid[];
  v_n integer;
  v_swept integer;
  i integer;
  v_prices numeric[] := ARRAY[2600000, 3000000, 3100000, 3200000, 3300000];
  v_age interval[] := ARRAY['20 days', '2 days', '2 days', '2 days', NULL]::interval[];
BEGIN
  SELECT array_agg(id) INTO v_ids FROM (SELECT id FROM rate.merchants LIMIT 5) m;
  v_n := coalesce(array_length(v_ids, 1), 0);
  IF v_n = 0 THEN
    RAISE EXCEPTION 'rate.merchants is empty: seed at least one merchant for the replay';
  END IF;

  INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, status)
  VALUES (v_master, 'fixture', 'freshness-2531', 'fixture:freshness-2531:128gb',
          'Fixture freshness 2531', 'fixture-freshness-2531', 'draft');

  FOR i IN 1 .. 5 LOOP
    INSERT INTO rate.products (cluster_id, origin, availability, price_current, merchant_id,
                               platform, platform_item_id, title, url, last_crawled_at)
    VALUES (v_master, 'crawl', 'in_stock', v_prices[i], v_ids[1 + (i - 1) % v_n],
            'fixture', 'fx-2531-' || i, 'Fixture listing ' || i, 'https://example.test/fx-2531-' || i,
            CASE WHEN v_age[i] IS NULL THEN NULL ELSE pg_catalog.now() - v_age[i] END);
  END LOOP;

  PERFORM rate.refresh_master_market_stats(v_master);

  v_swept := NULL;
  IF to_regprocedure('rate.refresh_stale_offer_market_stats()') IS NOT NULL THEN
    v_swept := rate.refresh_stale_offer_market_stats();
  END IF;

  INSERT INTO _fx
  SELECT m.min_price, m.max_price, m.merchant_count, v_swept
  FROM rate.master_products m WHERE m.id = v_master;
END $$;

-- V1 + V2: the row to compare with the table above
SELECT * FROM _fx;

ROLLBACK;
