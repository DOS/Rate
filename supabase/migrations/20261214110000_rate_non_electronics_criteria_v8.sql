-- =============================================================================
-- Migration: 20261214110000_rate_non_electronics_criteria_v8.sql
-- Purpose (DOS/Rate#2070): rating criteria v8 for the remaining 20 appliance,
-- finance, telecom, hosting, service, place, and retail categories, rebuilt
-- from the criteria that well-known review and comparison sites share
-- (Which?, Consumer Reports, RTINGS, CHOICE, NerdWallet, Bankrate, J.D. Power,
-- TechRadar, PCMag, Booking.com, Agoda, Airbnb, OpenTable, Labdoor,
-- BabyGearLab, Paula's Choice, ...).
-- The per-category source table is in the PR description.
-- Reference copy for review: apply to Production only with the product owner's
-- approval, through the DOS-Me migration ledger (AGENTS.md section 0.1).
-- =============================================================================
--
-- What it adds:
--   112 rows in rate.rating_criteria with criteria_version = 8 across 20 slugs
--   (air-conditioners, refrigerators, washing-machines, air-purifiers,
--    bank-savings, credit-cards, internet-telecom, vps-hosting, services,
--    restaurants, cafes, hotels, homestays, dental-clinics, gyms-fitness,
--    spas-aesthetics, english-centers, supplements, cosmetics, mother-baby):
--   5 or 6 criteria per slug, weights summing to 100 per slug, exactly 1
--   required (value or price) per slug.
--
-- Versioning: rows of versions 1..7 are left as they are. The review RPCs
-- read the newest version of a category (max(criteria_version)), so new
-- reviews of these 20 categories rate the v8 list, while every stored review
-- keeps rate.reviews.criteria_version and its own criteria_ratings keys.
-- The same lists live in packages/shared-data/src/rules/rating-criteria.ts
-- (RATING_CRITERIA_V8_VERSION); keep the two in step.
--
-- Data only: no schema, function or policy change. Idempotent: ON CONFLICT
-- (criteria_version, category_slug, key) DO UPDATE. One transaction.
--
-- Verify (first query returns 0 rows; second returns 1 row containing 0):
--   SELECT category_slug FROM rate.rating_criteria WHERE criteria_version = 8
--     GROUP BY category_slug
--     HAVING sum(weight) <> 100 OR count(*) FILTER (WHERE required) <> 1;
--   SELECT count(*) - 112 FROM rate.rating_criteria WHERE criteria_version = 8;
--   -- (expect 112 rows over 20 slugs; the first query returns nothing and the second returns 0)
--
-- Rollback:
--   Always roll back the deployed web/importer version together with deleting
--   v8 rows (or pause writes for the 20 categories until app and database
--   versions match), otherwise the v8 form sends keys that pre-v8 RPCs reject.
--   Reviews already written with v8 keep their stored version and ratings, so
--   only delete v8 rows before the first v8 review, or accept that existing v8
--   reviews lose their label lookup if rolled back:
--   DELETE FROM rate.rating_criteria WHERE criteria_version = 8;
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

INSERT INTO rate.rating_criteria (criteria_version, category_slug, key, weight, position, required)
VALUES
  -- services
  (8, 'services', 'service_quality', 35, 0, false),
  (8, 'services', 'price', 20, 1, true),
  (8, 'services', 'attitude', 20, 2, false),
  (8, 'services', 'speed', 15, 3, false),
  (8, 'services', 'reliability', 10, 4, false),
  -- air-conditioners
  (8, 'air-conditioners', 'cooling', 30, 0, false),
  (8, 'air-conditioners', 'energy_efficiency', 20, 1, false),
  (8, 'air-conditioners', 'noise', 15, 2, false),
  (8, 'air-conditioners', 'ease_of_use', 10, 3, false),
  (8, 'air-conditioners', 'features', 10, 4, false),
  (8, 'air-conditioners', 'value', 15, 5, true),
  -- refrigerators
  (8, 'refrigerators', 'cooling', 30, 0, false),
  (8, 'refrigerators', 'energy_efficiency', 20, 1, false),
  (8, 'refrigerators', 'capacity', 15, 2, false),
  (8, 'refrigerators', 'ease_of_use', 10, 3, false),
  (8, 'refrigerators', 'noise', 10, 4, false),
  (8, 'refrigerators', 'value', 15, 5, true),
  -- washing-machines
  (8, 'washing-machines', 'wash_quality', 35, 0, false),
  (8, 'washing-machines', 'energy_efficiency', 15, 1, false),
  (8, 'washing-machines', 'ease_of_use', 15, 2, false),
  (8, 'washing-machines', 'noise', 10, 3, false),
  (8, 'washing-machines', 'durability', 10, 4, false),
  (8, 'washing-machines', 'value', 15, 5, true),
  -- air-purifiers
  (8, 'air-purifiers', 'filtration', 35, 0, false),
  (8, 'air-purifiers', 'noise', 20, 1, false),
  (8, 'air-purifiers', 'filter_cost', 15, 2, false),
  (8, 'air-purifiers', 'features', 10, 3, false),
  (8, 'air-purifiers', 'design', 5, 4, false),
  (8, 'air-purifiers', 'value', 15, 5, true),
  -- bank-savings
  (8, 'bank-savings', 'interest_rate', 35, 0, false),
  (8, 'bank-savings', 'price', 20, 1, true),
  (8, 'bank-savings', 'ease_of_use', 20, 2, false),
  (8, 'bank-savings', 'service_quality', 15, 3, false),
  (8, 'bank-savings', 'safety', 10, 4, false),
  -- credit-cards
  (8, 'credit-cards', 'rewards', 30, 0, false),
  (8, 'credit-cards', 'price', 25, 1, true),
  (8, 'credit-cards', 'features', 15, 2, false),
  (8, 'credit-cards', 'ease_of_use', 15, 3, false),
  (8, 'credit-cards', 'service_quality', 15, 4, false),
  -- internet-telecom
  (8, 'internet-telecom', 'speed', 30, 0, false),
  (8, 'internet-telecom', 'reliability', 25, 1, false),
  (8, 'internet-telecom', 'price', 20, 2, true),
  (8, 'internet-telecom', 'service_quality', 15, 3, false),
  (8, 'internet-telecom', 'ease_of_use', 10, 4, false),
  -- vps-hosting
  (8, 'vps-hosting', 'performance', 25, 0, false),
  (8, 'vps-hosting', 'reliability', 25, 1, false),
  (8, 'vps-hosting', 'price', 20, 2, true),
  (8, 'vps-hosting', 'service_quality', 15, 3, false),
  (8, 'vps-hosting', 'features', 10, 4, false),
  (8, 'vps-hosting', 'ease_of_use', 5, 5, false),
  -- restaurants
  (8, 'restaurants', 'food_quality', 35, 0, false),
  (8, 'restaurants', 'service_attitude', 20, 1, false),
  (8, 'restaurants', 'ambiance', 15, 2, false),
  (8, 'restaurants', 'hygiene', 10, 3, false),
  (8, 'restaurants', 'price', 20, 4, true),
  -- cafes
  (8, 'cafes', 'food_quality', 30, 0, false),
  (8, 'cafes', 'ambiance', 20, 1, false),
  (8, 'cafes', 'service_attitude', 15, 2, false),
  (8, 'cafes', 'hygiene', 10, 3, false),
  (8, 'cafes', 'location', 10, 4, false),
  (8, 'cafes', 'price', 15, 5, true),
  -- hotels
  (8, 'hotels', 'cleanliness', 25, 0, false),
  (8, 'hotels', 'room_quality', 20, 1, false),
  (8, 'hotels', 'location', 15, 2, false),
  (8, 'hotels', 'service', 15, 3, false),
  (8, 'hotels', 'features', 10, 4, false),
  (8, 'hotels', 'value', 15, 5, true),
  -- homestays
  (8, 'homestays', 'cleanliness', 25, 0, false),
  (8, 'homestays', 'room_quality', 25, 1, false),
  (8, 'homestays', 'service', 15, 2, false),
  (8, 'homestays', 'location', 15, 3, false),
  (8, 'homestays', 'value', 20, 4, true),
  -- dental-clinics
  (8, 'dental-clinics', 'service_quality', 30, 0, false),
  (8, 'dental-clinics', 'hygiene', 25, 1, false),
  (8, 'dental-clinics', 'service_attitude', 15, 2, false),
  (8, 'dental-clinics', 'speed', 10, 3, false),
  (8, 'dental-clinics', 'location', 5, 4, false),
  (8, 'dental-clinics', 'price', 15, 5, true),
  -- gyms-fitness
  (8, 'gyms-fitness', 'quality', 30, 0, false),
  (8, 'gyms-fitness', 'hygiene', 20, 1, false),
  (8, 'gyms-fitness', 'service_attitude', 15, 2, false),
  (8, 'gyms-fitness', 'ambiance', 10, 3, false),
  (8, 'gyms-fitness', 'location', 10, 4, false),
  (8, 'gyms-fitness', 'value', 15, 5, true),
  -- spas-aesthetics
  (8, 'spas-aesthetics', 'service_quality', 30, 0, false),
  (8, 'spas-aesthetics', 'hygiene', 20, 1, false),
  (8, 'spas-aesthetics', 'service_attitude', 15, 2, false),
  (8, 'spas-aesthetics', 'ambiance', 10, 3, false),
  (8, 'spas-aesthetics', 'speed', 10, 4, false),
  (8, 'spas-aesthetics', 'price', 15, 5, true),
  -- english-centers
  (8, 'english-centers', 'service_quality', 30, 0, false),
  (8, 'english-centers', 'effectiveness', 15, 1, false),
  (8, 'english-centers', 'service_attitude', 15, 2, false),
  (8, 'english-centers', 'quality', 15, 3, false),
  (8, 'english-centers', 'location', 10, 4, false),
  (8, 'english-centers', 'value', 15, 5, true),
  -- supplements
  (8, 'supplements', 'effectiveness', 30, 0, false),
  (8, 'supplements', 'ingredients', 25, 1, false),
  (8, 'supplements', 'safety', 15, 2, false),
  (8, 'supplements', 'tolerance', 15, 3, false),
  (8, 'supplements', 'value', 15, 4, true),
  -- cosmetics
  (8, 'cosmetics', 'effectiveness', 30, 0, false),
  (8, 'cosmetics', 'skin_feel', 20, 1, false),
  (8, 'cosmetics', 'ingredients', 15, 2, false),
  (8, 'cosmetics', 'tolerance', 15, 3, false),
  (8, 'cosmetics', 'packaging', 5, 4, false),
  (8, 'cosmetics', 'value', 15, 5, true),
  -- mother-baby
  (8, 'mother-baby', 'safety', 35, 0, false),
  (8, 'mother-baby', 'quality', 25, 1, false),
  (8, 'mother-baby', 'ease_of_use', 15, 2, false),
  (8, 'mother-baby', 'comfort', 10, 3, false),
  (8, 'mother-baby', 'value', 15, 4, true)
ON CONFLICT (criteria_version, category_slug, key) DO UPDATE
SET weight = EXCLUDED.weight,
    position = EXCLUDED.position,
    required = EXCLUDED.required;

COMMIT;
