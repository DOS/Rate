-- =============================================================================
-- Migration: 20261227100000_rate_hospitals_clinics_and_schools.sql
-- Purpose (DOS/DOS.Me#2245): Add 2 owner-approved consolidated Place categories
-- for Rate.vn (see DOS/Rate-Services#1531 proposal):
--   1. Seed canonical Place categories in rate.categories:
--      - `hospitals-clinics` ('Bệnh viện & Phòng khám', icon 'hospital',
--        display_order = 37)
--      - `schools` ('Trường học', icon 'graduation-cap', display_order = 38)
--   2. Register `'hospitals-clinics'` and `'schools'` in
--      rate.is_sizeless_category_slug(text) (32 -> 34 slugs, preserving all 32
--      existing slugs), enforcing service_role-only EXECUTE ACL.
--   3. Widen rate.relation_types row `part_of_chain` allowed_source_categories
--      from 9 Place slugs to 11 Place slugs by appending `'hospitals-clinics'`
--      and `'schools'`, keeping allowed_target_categories = ARRAY['chains', 'banks'].
--   4. Seed 5 place-level rate.rating_criteria rows per category at
--      criteria_version = 8 (sum = 100, required = 1 `service_quality` each;
--      historical versions untouched).
--   5. Verify zero authenticator privileges remain on touched functions.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17, and
-- standalone for conflict-free selective promotion from dev onto main.
--
-- Rollback reference (if needed prior to production traffic):
--   DELETE FROM rate.rating_criteria
--     WHERE criteria_version = 8
--       AND category_slug IN ('hospitals-clinics', 'schools');
--   UPDATE rate.relation_types
--   SET allowed_source_categories = ARRAY[
--     'restaurants', 'cafes', 'hotels', 'homestays',
--     'dental-clinics', 'gyms-fitness', 'spas-aesthetics', 'english-centers',
--     'bank-branches'
--   ]
--   WHERE code = 'part_of_chain';
--   -- Restore rate.is_sizeless_category_slug(text) from 20261222100000.
--   DELETE FROM rate.categories
--     WHERE slug IN ('hospitals-clinics', 'schools');
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- 1. Canonical Place categories (`hospitals-clinics`, `schools`) --------------

INSERT INTO rate.categories (name, slug, icon, display_order)
VALUES
  ('Bệnh viện & Phòng khám', 'hospitals-clinics', 'hospital', 37),
  ('Trường học', 'schools', 'graduation-cap', 38)
ON CONFLICT (slug) DO UPDATE
SET name = EXCLUDED.name,
    icon = EXCLUDED.icon,
    display_order = EXCLUDED.display_order
WHERE (
  rate.categories.name,
  rate.categories.icon,
  rate.categories.display_order
) IS DISTINCT FROM (
  EXCLUDED.name,
  EXCLUDED.icon,
  EXCLUDED.display_order
);

DO $verify_categories$
DECLARE
  v_hospitals record;
  v_schools record;
BEGIN
  SELECT c.name, c.icon, c.display_order
  INTO v_hospitals
  FROM rate.categories c
  WHERE c.slug = 'hospitals-clinics';

  IF NOT FOUND
     OR v_hospitals.name IS DISTINCT FROM 'Bệnh viện & Phòng khám'
     OR v_hospitals.icon IS DISTINCT FROM 'hospital'
     OR v_hospitals.display_order IS DISTINCT FROM 37 THEN
    RAISE EXCEPTION 'rate.categories hospitals-clinics mismatch: %', v_hospitals;
  END IF;

  SELECT c.name, c.icon, c.display_order
  INTO v_schools
  FROM rate.categories c
  WHERE c.slug = 'schools';

  IF NOT FOUND
     OR v_schools.name IS DISTINCT FROM 'Trường học'
     OR v_schools.icon IS DISTINCT FROM 'graduation-cap'
     OR v_schools.display_order IS DISTINCT FROM 38 THEN
    RAISE EXCEPTION 'rate.categories schools mismatch: %', v_schools;
  END IF;
END
$verify_categories$;

-- 2. Register both slugs in rate.is_sizeless_category_slug(text) (32 -> 34) ---

CREATE OR REPLACE FUNCTION rate.is_sizeless_category_slug(p_slug text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT COALESCE(p_slug, '') = ANY (ARRAY[
    'earbuds',
    'tvs', 'air-conditioners', 'refrigerators', 'washing-machines', 'air-purifiers',
    'bank-savings', 'internet-telecom',
    'supplements', 'cosmetics', 'mother-baby',
    'restaurants', 'cafes', 'hotels', 'homestays',
    'dental-clinics', 'gyms-fitness',
    'spas-aesthetics', 'english-centers', 'credit-cards',
    'monitors', 'cameras', 'vps-hosting',
    'real-estate-projects', 'real-estate-developers',
    'real-estate-contractors', 'property-management',
    'chains',
    'banks',
    'bank-branches',
    'hosting-providers',
    'telecom-providers',
    'hospitals-clinics',
    'schools'
  ]);
$$;

-- 3. Widen `part_of_chain` allowed_source_categories (9 -> 11 Place slugs) ----

UPDATE rate.relation_types
SET allowed_source_categories = ARRAY[
      'restaurants', 'cafes', 'hotels', 'homestays',
      'dental-clinics', 'gyms-fitness', 'spas-aesthetics', 'english-centers',
      'bank-branches',
      'hospitals-clinics', 'schools'
    ],
    allowed_target_categories = ARRAY['chains', 'banks']
WHERE code = 'part_of_chain'
  AND (
    allowed_source_categories IS DISTINCT FROM ARRAY[
      'restaurants', 'cafes', 'hotels', 'homestays',
      'dental-clinics', 'gyms-fitness', 'spas-aesthetics', 'english-centers',
      'bank-branches',
      'hospitals-clinics', 'schools'
    ]
    OR allowed_target_categories IS DISTINCT FROM ARRAY['chains', 'banks']
  );

DO $verify_relation_types$
DECLARE
  v_chain_sources text[];
  v_chain_targets text[];
BEGIN
  SELECT rt.allowed_source_categories, rt.allowed_target_categories
  INTO v_chain_sources, v_chain_targets
  FROM rate.relation_types rt
  WHERE rt.code = 'part_of_chain';

  IF v_chain_sources IS DISTINCT FROM ARRAY[
    'restaurants', 'cafes', 'hotels', 'homestays',
    'dental-clinics', 'gyms-fitness', 'spas-aesthetics', 'english-centers',
    'bank-branches',
    'hospitals-clinics', 'schools'
  ]
     OR v_chain_targets IS DISTINCT FROM ARRAY['chains', 'banks'] THEN
    RAISE EXCEPTION 'rate.relation_types part_of_chain mismatch: sources=%, targets=%', v_chain_sources, v_chain_targets;
  END IF;
END
$verify_relation_types$;

-- 4. Place rating criteria (criteria_version = 8) -----------------------------
-- Weights sum to 100 per category; exactly 1 required criterion (`service_quality`).
-- Labels live in DOS/Rate i18n (VI / EN / CS):
--   hospitals-clinics:
--     service_quality  -> Chuyên môn & chất lượng khám chữa bệnh (required)
--     hygiene          -> Cơ sở vật chất & vệ sinh
--     speed            -> Quy trình & thời gian chờ
--     service_attitude -> Thái độ nhân viên y tế
--     transparency     -> Minh bạch chi phí & BHYT
--   schools:
--     service_quality  -> Chất lượng giảng dạy & đào tạo (required)
--     quality          -> Cơ sở vật chất & an toàn
--     service_attitude -> Môi trường học đường & hỗ trợ
--     effectiveness    -> Chương trình & hiệu quả đầu ra
--     value            -> Học phí so với giá trị

DELETE FROM rate.rating_criteria
WHERE criteria_version = 8
  AND category_slug = 'hospitals-clinics'
  AND key NOT IN ('service_quality', 'hygiene', 'speed', 'service_attitude', 'transparency');

DELETE FROM rate.rating_criteria
WHERE criteria_version = 8
  AND category_slug = 'schools'
  AND key NOT IN ('service_quality', 'quality', 'service_attitude', 'effectiveness', 'value');

INSERT INTO rate.rating_criteria (criteria_version, category_slug, key, weight, position, required)
VALUES
  -- hospitals-clinics (sum = 100, required = 1)
  (8, 'hospitals-clinics', 'service_quality', 30, 0, true),
  (8, 'hospitals-clinics', 'hygiene', 20, 1, false),
  (8, 'hospitals-clinics', 'speed', 20, 2, false),
  (8, 'hospitals-clinics', 'service_attitude', 15, 3, false),
  (8, 'hospitals-clinics', 'transparency', 15, 4, false),
  -- schools (sum = 100, required = 1)
  (8, 'schools', 'service_quality', 30, 0, true),
  (8, 'schools', 'quality', 20, 1, false),
  (8, 'schools', 'service_attitude', 20, 2, false),
  (8, 'schools', 'effectiveness', 15, 3, false),
  (8, 'schools', 'value', 15, 4, false)
ON CONFLICT (criteria_version, category_slug, key) DO UPDATE
SET weight = EXCLUDED.weight,
    position = EXCLUDED.position,
    required = EXCLUDED.required
WHERE (
  rate.rating_criteria.weight,
  rate.rating_criteria.position,
  rate.rating_criteria.required
) IS DISTINCT FROM (
  EXCLUDED.weight,
  EXCLUDED.position,
  EXCLUDED.required
);

DO $verify_rating_criteria$
DECLARE
  v_slug text;
  v_count integer;
  v_sum integer;
  v_req_count integer;
  v_req_key text;
BEGIN
  FOREACH v_slug IN ARRAY ARRAY['hospitals-clinics', 'schools'] LOOP
    SELECT
      pg_catalog.count(*)::integer,
      COALESCE(pg_catalog.sum(rc.weight), 0)::integer,
      pg_catalog.count(*) FILTER (WHERE rc.required)::integer,
      pg_catalog.min(rc.key) FILTER (WHERE rc.required)
    INTO v_count, v_sum, v_req_count, v_req_key
    FROM rate.rating_criteria rc
    WHERE rc.criteria_version = 8
      AND rc.category_slug = v_slug;

    IF v_count <> 5 OR v_sum <> 100 OR v_req_count <> 1 OR v_req_key IS DISTINCT FROM 'service_quality' THEN
      RAISE EXCEPTION 'rate.rating_criteria v8 % invariant failed: count=%, sum=%, req_count=%, req_key=%',
        v_slug, v_count, v_sum, v_req_count, v_req_key;
    END IF;
  END LOOP;
END
$verify_rating_criteria$;

-- 5. Least-privilege function grants & zero-authenticator ACL guard -----------

REVOKE ALL ON FUNCTION rate.is_sizeless_category_slug(text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;

GRANT EXECUTE ON FUNCTION rate.is_sizeless_category_slug(text)
  TO service_role;

-- Verify zero privileges remain for authenticator on every touched function.
DO $verify_zero_authenticator$
DECLARE
  v_auth_oid oid := pg_catalog.to_regrole('authenticator');
  v_proc text;
  v_proc_oid regprocedure;
BEGIN
  IF v_auth_oid IS NULL THEN
    RETURN;
  END IF;

  FOREACH v_proc IN ARRAY ARRAY[
    'rate.is_sizeless_category_slug(text)'
  ] LOOP
    v_proc_oid := pg_catalog.to_regprocedure(v_proc);
    IF v_proc_oid IS NOT NULL AND pg_catalog.has_function_privilege(v_auth_oid, v_proc_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'authenticator EXECUTE privilege remains on function % (current_user=%)', v_proc, current_user;
    END IF;
  END LOOP;
END
$verify_zero_authenticator$;

COMMIT;
