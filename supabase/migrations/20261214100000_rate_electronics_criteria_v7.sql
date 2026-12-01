-- =============================================================================
-- Migration: 20261214100000_rate_electronics_criteria_v7.sql
-- Purpose (DOS/Rate#2065): rating criteria v7 for the electronics categories,
-- rebuilt from the criteria that well-known review sites share (RTINGS,
-- Notebookcheck, DXOMARK, DPReview, Which?, TechRadar, Tom's Guide, ...).
-- The per-category source table is in the PR description.
-- Reference copy for review: apply to Production only with the product owner's
-- approval, through the DOS-Me migration ledger (AGENTS.md section 0.1).
-- =============================================================================
--
-- What it adds:
--   47 rows in rate.rating_criteria with criteria_version = 7 across 7 slugs
--   (smartphones, tablets, laptops, earbuds, tvs, monitors, cameras): 6 or 7
--   criteria per slug, weights summing to 100 per slug, exactly 1 required
--   (value) per slug. Smartwatches already matched the sources and are not
--   touched.
--
-- Versioning: rows of versions 1, 2 and 6 are left as they are. The review
-- RPCs read the newest version of a category (max(criteria_version)), so new
-- reviews of these 7 categories rate the v7 list, while every stored review
-- keeps rate.reviews.criteria_version and its own criteria_ratings keys.
-- The same lists live in packages/shared-data/src/rules/rating-criteria.ts
-- (RATING_CRITERIA_V7_VERSION); keep the two in step.
--
-- Data only: no schema, function or policy change. Idempotent: ON CONFLICT
-- (criteria_version, category_slug, key) DO UPDATE. One transaction.
--
-- Verify (first query returns 0 rows; second returns 1 row containing 0):
--   SELECT category_slug FROM rate.rating_criteria WHERE criteria_version = 7
--     GROUP BY category_slug
--     HAVING sum(weight) <> 100 OR count(*) FILTER (WHERE required) <> 1;
--   SELECT count(*) - 47 FROM rate.rating_criteria WHERE criteria_version = 7;
--   -- (expect 47 rows over 7 slugs; the first query returns nothing and the second returns 0)
--
-- Rollback:
--   Always roll back the deployed web/importer version together with deleting
--   v7 rows (or pause writes for the 7 categories until app and database
--   versions match), otherwise the v7 form sends keys that pre-v7 RPCs reject.
--   Reviews already written with v7 keep their stored version and ratings, so
--   only delete v7 rows before the first v7 review, or accept that existing v7
--   reviews lose their label lookup if rolled back:
--   DELETE FROM rate.rating_criteria WHERE criteria_version = 7;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

INSERT INTO rate.rating_criteria (criteria_version, category_slug, key, weight, position, required)
VALUES
  -- smartphones
  (7, 'smartphones', 'camera', 22, 0, false),
  (7, 'smartphones', 'battery', 16, 1, false),
  (7, 'smartphones', 'display', 14, 2, false),
  (7, 'smartphones', 'performance', 14, 3, false),
  (7, 'smartphones', 'design', 8, 4, false),
  (7, 'smartphones', 'software', 6, 5, false),
  (7, 'smartphones', 'value', 20, 6, true),
  -- tablets
  (7, 'tablets', 'display', 20, 0, false),
  (7, 'tablets', 'performance', 18, 1, false),
  (7, 'tablets', 'battery', 18, 2, false),
  (7, 'tablets', 'design', 14, 3, false),
  (7, 'tablets', 'software', 10, 4, false),
  (7, 'tablets', 'camera', 5, 5, false),
  (7, 'tablets', 'value', 15, 6, true),
  -- laptops
  (7, 'laptops', 'performance', 22, 0, false),
  (7, 'laptops', 'battery', 18, 1, false),
  (7, 'laptops', 'display', 17, 2, false),
  (7, 'laptops', 'design', 10, 3, false),
  (7, 'laptops', 'keyboard', 8, 4, false),
  (7, 'laptops', 'connectivity', 5, 5, false),
  (7, 'laptops', 'value', 20, 6, true),
  -- earbuds
  (7, 'earbuds', 'sound', 30, 0, false),
  (7, 'earbuds', 'anc', 15, 1, false),
  (7, 'earbuds', 'comfort', 15, 2, false),
  (7, 'earbuds', 'battery', 10, 3, false),
  (7, 'earbuds', 'calls', 10, 4, false),
  (7, 'earbuds', 'connectivity', 5, 5, false),
  (7, 'earbuds', 'value', 15, 6, true),
  -- tvs
  (7, 'tvs', 'display', 35, 0, false),
  (7, 'tvs', 'sound', 10, 1, false),
  (7, 'tvs', 'gaming', 10, 2, false),
  (7, 'tvs', 'software', 10, 3, false),
  (7, 'tvs', 'design', 10, 4, false),
  (7, 'tvs', 'connectivity', 5, 5, false),
  (7, 'tvs', 'value', 20, 6, true),
  -- monitors
  (7, 'monitors', 'color', 22, 0, false),
  (7, 'monitors', 'response_time', 20, 1, false),
  (7, 'monitors', 'brightness', 15, 2, false),
  (7, 'monitors', 'design', 13, 3, false),
  (7, 'monitors', 'connectivity', 10, 4, false),
  (7, 'monitors', 'value', 20, 5, true),
  -- cameras
  (7, 'cameras', 'camera', 30, 0, false),
  (7, 'cameras', 'performance', 20, 1, false),
  (7, 'cameras', 'video', 15, 2, false),
  (7, 'cameras', 'design', 15, 3, false),
  (7, 'cameras', 'battery', 5, 4, false),
  (7, 'cameras', 'value', 15, 5, true)
ON CONFLICT (criteria_version, category_slug, key) DO UPDATE
SET weight = EXCLUDED.weight,
    position = EXCLUDED.position,
    required = EXCLUDED.required;

COMMIT;
