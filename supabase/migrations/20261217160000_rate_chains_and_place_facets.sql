-- =============================================================================
-- Migration: 20261217160000_rate_chains_and_place_facets.sql
-- Purpose (DOS/DOS.Me#2104): Phase 2A of Model 1+ Multi-Branch Places & Chain
-- Brands architecture for Rate.vn (See DOS/Rate-Services#1435):
--   1. Seed canonical organization category `chains` ('Chuỗi thương hiệu',
--      icon 'store', display_order 32) and register 'chains' in
--      rate.is_sizeless_category_slug(text).
--   2. Seed 5 chain-level rate.rating_criteria rows at criteria_version = 8
--      (consistency 30, quality 25, service_attitude 20, value 15 required,
--      convenience 10; sum = 100, required = 1; historical versions untouched).
--   3. Update rate.relation_types row `part_of_chain` so
--      allowed_target_categories = ARRAY['chains'] while preserving all 8
--      Place allowed_source_categories.
--   4. Add 5 public read RPCs (STABLE SECURITY DEFINER SET search_path = ''):
--      - rate.get_chain_branches(uuid, text, text, text, integer, integer)
--      - rate.get_place_location_facets(text, text)
--      - rate.get_place_item_ids_by_location(text, text, text)
--      - rate.get_chain_sector_facets()
--      - rate.get_chain_item_ids_by_sector(text)
--   5. Enforce least-privilege EXECUTE grants and verify zero authenticator
--      privileges across all new and updated functions.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17, and
-- standalone for conflict-free selective promotion from dev onto main.
--
-- Rollback reference (if needed prior to production traffic):
--   DROP FUNCTION IF EXISTS rate.get_chain_item_ids_by_sector(text);
--   DROP FUNCTION IF EXISTS rate.get_chain_sector_facets();
--   DROP FUNCTION IF EXISTS rate.get_place_item_ids_by_location(text, text, text);
--   DROP FUNCTION IF EXISTS rate.get_place_location_facets(text, text);
--   DROP FUNCTION IF EXISTS rate.get_chain_branches(uuid, text, text, text, integer, integer);
--   UPDATE rate.relation_types SET allowed_target_categories = '{}'::text[] WHERE code = 'part_of_chain';
--   DELETE FROM rate.rating_criteria WHERE criteria_version = 8 AND category_slug = 'chains';
--   DELETE FROM rate.categories WHERE slug = 'chains';
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- 1. Canonical organization category `chains` ---------------------------------

INSERT INTO rate.categories (name, slug, icon, display_order)
VALUES ('Chuỗi thương hiệu', 'chains', 'store', 32)
ON CONFLICT (slug) DO UPDATE
SET name = EXCLUDED.name,
    icon = EXCLUDED.icon,
    display_order = EXCLUDED.display_order;

-- 2. Register `chains` as a sizeless category slug ----------------------------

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
    'chains'
  ]);
$$;

-- 3. Chain-level rating criteria (criteria_version = 8) -----------------------
-- Weights sum to 100; exactly 1 required criterion (`value`).
-- Labels live in DOS/Rate i18n:
--   consistency      -> 'Độ đồng đều chi nhánh' / 'Branch Consistency'
--   quality          -> 'Chất lượng cốt lõi' / 'Core Quality'
--   service_attitude -> 'Dịch vụ & CSKH' / 'Service & Support'
--   value            -> 'Giá trị thương hiệu' / 'Brand Value' (required)
--   convenience      -> 'Độ phủ & tiện lợi' / 'Coverage & Convenience'

INSERT INTO rate.rating_criteria (criteria_version, category_slug, key, weight, position, required)
VALUES
  (8, 'chains', 'consistency', 30, 0, false),
  (8, 'chains', 'quality', 25, 1, false),
  (8, 'chains', 'service_attitude', 20, 2, false),
  (8, 'chains', 'value', 15, 3, true),
  (8, 'chains', 'convenience', 10, 4, false)
ON CONFLICT (criteria_version, category_slug, key) DO UPDATE
SET weight = EXCLUDED.weight,
    position = EXCLUDED.position,
    required = EXCLUDED.required;

-- 4. Target category vocabulary for `part_of_chain` ---------------------------

UPDATE rate.relation_types
SET allowed_target_categories = ARRAY['chains']
WHERE code = 'part_of_chain'
  AND allowed_target_categories IS DISTINCT FROM ARRAY['chains'];

-- 5. Public Chain Branches & Place Location Taxonomy RPCs ---------------------

CREATE OR REPLACE FUNCTION rate.get_chain_branches(
  p_chain_item_id uuid,
  p_province_code text DEFAULT NULL,
  p_district_code text DEFAULT NULL,
  p_sort text DEFAULT 'rating_desc',
  p_limit integer DEFAULT 24,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := LEAST(100, GREATEST(1, COALESCE(p_limit, 24)));
  v_offset integer := GREATEST(0, COALESCE(p_offset, 0));
  v_province text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_province_code, ''))), '');
  -- District codes collide across Vietnamese provinces (e.g. tan-phu, chau-thanh);
  -- only apply district filtering when a province is explicitly selected.
  v_district text := CASE
    WHEN v_province IS NULL THEN NULL
    ELSE NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_district_code, ''))), '')
  END;
  v_sort_raw text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_sort, 'rating_desc')));
  v_sort text := CASE
    WHEN v_sort_raw IN ('rating_desc', 'reviews_desc', 'expert_desc', 'name_asc') THEN v_sort_raw
    ELSE 'rating_desc'
  END;
  v_empty jsonb := pg_catalog.jsonb_build_object(
    'total', 0,
    'filtered_total', 0,
    'limit', v_limit,
    'offset', v_offset,
    'provinces', '[]'::jsonb,
    'districts', '[]'::jsonb,
    'branches', '[]'::jsonb
  );
  v_result jsonb;
BEGIN
  IF p_chain_item_id IS NULL THEN
    RETURN v_empty;
  END IF;

  -- Anti-oracle publication & category boundary: missing, draft, archived, or
  -- non-chains items return the exact same empty payload.
  IF NOT EXISTS (
    SELECT 1
    FROM rate.items i
    JOIN rate.categories c ON c.id = i.category_id
    WHERE i.id = p_chain_item_id
      AND i.status = 'published'
      AND c.slug = 'chains'
  ) THEN
    RETURN v_empty;
  END IF;

  WITH distinct_sources AS (
    SELECT DISTINCT ir.source_item_id
    FROM rate.item_relations ir
    WHERE ir.relation_type = 'part_of_chain'
      AND ir.target_item_id = p_chain_item_id
      AND ir.status = 'published'
  ),
  raw_branches AS (
    SELECT
      s.id AS item_id,
      s.slug,
      s.name,
      sc.slug AS category_slug,
      COALESCE(s.thumbnail, s.images[1]) AS thumbnail_url,
      s.rating_score,
      s.user_rating_weighted,
      COALESCE(s.authentic_review_count, 0) AS authentic_review_count,
      s.expert_rating,
      COALESCE(s.expert_source_count, 0) AS expert_source_count,
      rep.address,
      rep.province_code,
      rep.district_code,
      rep.price_min,
      rep.price_max,
      rep.price_tier,
      rep.price_unit,
      rep.opening_hours,
      rep.phone,
      rep.star_rating,
      CASE
        WHEN COALESCE(NULLIF(s.rating_score, 0), NULLIF(s.user_rating_weighted, 0)) IS NULL THEN NULL
        WHEN COALESCE(NULLIF(s.rating_score, 0), NULLIF(s.user_rating_weighted, 0)) > 10
          THEN COALESCE(NULLIF(s.rating_score, 0), NULLIF(s.user_rating_weighted, 0)) / 20.0
        WHEN COALESCE(NULLIF(s.rating_score, 0), NULLIF(s.user_rating_weighted, 0)) > 5
          THEN COALESCE(NULLIF(s.rating_score, 0), NULLIF(s.user_rating_weighted, 0)) / 2.0
        ELSE COALESCE(NULLIF(s.rating_score, 0), NULLIF(s.user_rating_weighted, 0))
      END AS effective_user_rating,
      CASE
        WHEN NULLIF(s.expert_rating, 0) IS NULL THEN NULL
        WHEN s.expert_rating > 10 THEN s.expert_rating / 20.0
        WHEN s.expert_rating > 5 THEN s.expert_rating / 2.0
        ELSE s.expert_rating
      END AS effective_expert_rating
    FROM distinct_sources ds
    JOIN rate.items s
      ON s.id = ds.source_item_id
     AND s.status = 'published'
    LEFT JOIN rate.categories sc
      ON sc.id = s.category_id
    LEFT JOIN LATERAL (
      SELECT
        pd.address,
        pd.province_code,
        pd.district_code,
        pd.price_min,
        pd.price_max,
        pd.price_tier,
        pd.price_unit,
        pd.opening_hours,
        pd.phone,
        pd.star_rating
      FROM rate.master_products mp
      LEFT JOIN rate.place_details pd ON pd.master_id = mp.id
      WHERE mp.item_id = s.id
        AND mp.status = 'published'
      ORDER BY
        (pd.master_id IS NOT NULL) DESC,
        (mp.id = s.default_variant_id) DESC NULLS LAST,
        mp.created_at ASC,
        mp.id ASC
      LIMIT 1
    ) rep ON true
  ),
  all_branches AS MATERIALIZED (
    SELECT
      rb.*,
      -- Canonical Rate.vn dual-score blend: 60% user + 40% expert when both exist.
      CASE
        WHEN rb.effective_user_rating IS NOT NULL AND rb.effective_expert_rating IS NOT NULL
          THEN (rb.effective_user_rating * 0.6) + (rb.effective_expert_rating * 0.4)
        ELSE COALESCE(rb.effective_user_rating, rb.effective_expert_rating)
      END AS sort_rating
    FROM raw_branches rb
  ),
  province_facets AS (
    SELECT
      ab.province_code AS code,
      pg_catalog.count(*)::integer AS cnt
    FROM all_branches ab
    WHERE ab.province_code IS NOT NULL
    GROUP BY ab.province_code
  ),
  district_facets AS (
    SELECT
      ab.district_code AS code,
      ab.province_code,
      pg_catalog.count(*)::integer AS cnt
    FROM all_branches ab
    WHERE ab.district_code IS NOT NULL
      AND (v_province IS NULL OR ab.province_code = v_province)
    GROUP BY ab.province_code, ab.district_code
  ),
  filtered_branches AS MATERIALIZED (
    SELECT ab.*
    FROM all_branches ab
    WHERE (v_province IS NULL OR ab.province_code = v_province)
      AND (v_district IS NULL OR ab.district_code = v_district)
  ),
  ranked AS (
    SELECT
      fb.*,
      pg_catalog.row_number() OVER (
        ORDER BY
          CASE WHEN v_sort = 'rating_desc'  THEN fb.sort_rating END DESC NULLS LAST,
          CASE WHEN v_sort = 'reviews_desc' THEN fb.authentic_review_count END DESC NULLS LAST,
          CASE WHEN v_sort = 'expert_desc'  THEN fb.effective_expert_rating END DESC NULLS LAST,
          CASE WHEN v_sort = 'expert_desc'  THEN fb.expert_source_count END DESC NULLS LAST,
          CASE WHEN v_sort = 'name_asc'     THEN fb.name END ASC NULLS LAST,
          CASE WHEN v_sort IN ('reviews_desc', 'expert_desc') THEN fb.sort_rating END DESC NULLS LAST,
          CASE WHEN v_sort = 'rating_desc'  THEN fb.authentic_review_count END DESC NULLS LAST,
          fb.name ASC,
          fb.item_id ASC
      ) AS ord
    FROM filtered_branches fb
  ),
  paged AS (
    SELECT r.*
    FROM ranked r
    WHERE r.ord > v_offset::bigint
      AND r.ord <= (v_offset::bigint + v_limit::bigint)
  )
  SELECT pg_catalog.jsonb_build_object(
    'total', (SELECT pg_catalog.count(*)::integer FROM all_branches),
    'filtered_total', (SELECT pg_catalog.count(*)::integer FROM filtered_branches),
    'limit', v_limit,
    'offset', v_offset,
    'provinces', COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object('code', pf.code, 'count', pf.cnt)
          ORDER BY pf.cnt DESC, pf.code ASC
        )
        FROM province_facets pf
      ),
      '[]'::jsonb
    ),
    'districts', COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'code', df.code,
            'province_code', df.province_code,
            'count', df.cnt
          )
          ORDER BY df.cnt DESC, df.province_code ASC, df.code ASC
        )
        FROM district_facets df
      ),
      '[]'::jsonb
    ),
    'branches', COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'item_id', p.item_id,
            'slug', p.slug,
            'name', p.name,
            'category_slug', p.category_slug,
            'thumbnail_url', p.thumbnail_url,
            'rating_score', p.rating_score,
            'user_rating_weighted', p.user_rating_weighted,
            'authentic_review_count', p.authentic_review_count,
            'expert_rating', p.expert_rating,
            'expert_source_count', p.expert_source_count,
            'address', p.address,
            'province_code', p.province_code,
            'district_code', p.district_code,
            'price_min', p.price_min,
            'price_max', p.price_max,
            'price_tier', p.price_tier,
            'price_unit', p.price_unit,
            'opening_hours', p.opening_hours,
            'phone', p.phone,
            'star_rating', p.star_rating
          )
          ORDER BY p.ord ASC
        )
        FROM paged p
      ),
      '[]'::jsonb
    )
  )
  INTO v_result;

  RETURN COALESCE(v_result, v_empty);
END $$;

COMMENT ON FUNCTION rate.get_chain_branches(uuid, text, text, text, integer, integer) IS
  'Returns paginated, location-filterable published branches linked via part_of_chain to a published chain Item, with province/district facets and totals.';

CREATE OR REPLACE FUNCTION rate.get_place_location_facets(
  p_category_slug text,
  p_province_code text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cat_slug text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_category_slug, ''))), '');
  v_province text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_province_code, ''))), '');
  v_cat_id uuid;
  v_empty jsonb := pg_catalog.jsonb_build_object(
    'provinces', '[]'::jsonb,
    'districts', '[]'::jsonb
  );
  v_result jsonb;
BEGIN
  IF v_cat_slug IS NULL THEN
    RETURN v_empty;
  END IF;

  SELECT c.id INTO v_cat_id
  FROM rate.categories c
  WHERE c.slug = v_cat_slug;

  IF v_cat_id IS NULL THEN
    RETURN v_empty;
  END IF;

  -- Count distinct published items per location across ALL published variants so
  -- facet counts always equal cardinality(get_place_item_ids_by_location(...)).
  WITH place_variants AS MATERIALIZED (
    SELECT
      i.id AS item_id,
      pd.province_code,
      pd.district_code
    FROM rate.items i
    JOIN rate.master_products mp
      ON mp.item_id = i.id
     AND mp.status = 'published'
    JOIN rate.place_details pd
      ON pd.master_id = mp.id
    WHERE i.category_id = v_cat_id
      AND i.status = 'published'
  ),
  province_counts AS (
    SELECT
      pv.province_code AS code,
      pg_catalog.count(DISTINCT pv.item_id)::integer AS cnt
    FROM place_variants pv
    WHERE pv.province_code IS NOT NULL
    GROUP BY pv.province_code
  ),
  district_counts AS (
    SELECT
      pv.district_code AS code,
      pv.province_code,
      pg_catalog.count(DISTINCT pv.item_id)::integer AS cnt
    FROM place_variants pv
    WHERE pv.district_code IS NOT NULL
      AND (v_province IS NULL OR pv.province_code = v_province)
    GROUP BY pv.province_code, pv.district_code
  )
  SELECT pg_catalog.jsonb_build_object(
    'provinces', COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object('code', pc.code, 'count', pc.cnt)
          ORDER BY pc.cnt DESC, pc.code ASC
        )
        FROM province_counts pc
      ),
      '[]'::jsonb
    ),
    'districts', COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'code', dc.code,
            'province_code', dc.province_code,
            'count', dc.cnt
          )
          ORDER BY dc.cnt DESC, dc.province_code ASC, dc.code ASC
        )
        FROM district_counts dc
      ),
      '[]'::jsonb
    )
  )
  INTO v_result;

  RETURN COALESCE(v_result, v_empty);
END $$;

COMMENT ON FUNCTION rate.get_place_location_facets(text, text) IS
  'Returns nested province_code and district_code counts for distinct published Place items in a category; districts scope to p_province_code when provided.';

CREATE OR REPLACE FUNCTION rate.get_place_item_ids_by_location(
  p_category_slug text,
  p_province_code text,
  p_district_code text DEFAULT NULL
)
RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cat_slug text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_category_slug, ''))), '');
  v_province text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_province_code, ''))), '');
  v_district text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_district_code, ''))), '');
  v_cat_id uuid;
  v_ids uuid[] := '{}'::uuid[];
BEGIN
  IF v_cat_slug IS NULL OR v_province IS NULL THEN
    RETURN v_ids;
  END IF;

  SELECT c.id INTO v_cat_id
  FROM rate.categories c
  WHERE c.slug = v_cat_slug;

  IF v_cat_id IS NULL THEN
    RETURN v_ids;
  END IF;

  -- Separate branches so the planner always uses idx_rate_place_details_province_district
  -- directly on (province_code) or (province_code, district_code).
  IF v_district IS NULL THEN
    SELECT COALESCE(pg_catalog.array_agg(matched.item_id ORDER BY matched.item_id), '{}'::uuid[])
    INTO v_ids
    FROM (
      SELECT DISTINCT i.id AS item_id
      FROM rate.place_details pd
      JOIN rate.master_products mp
        ON mp.id = pd.master_id
       AND mp.status = 'published'
       AND mp.item_id IS NOT NULL
      JOIN rate.items i
        ON i.id = mp.item_id
       AND i.status = 'published'
       AND i.category_id = v_cat_id
      WHERE pd.province_code = v_province
    ) matched;
  ELSE
    SELECT COALESCE(pg_catalog.array_agg(matched.item_id ORDER BY matched.item_id), '{}'::uuid[])
    INTO v_ids
    FROM (
      SELECT DISTINCT i.id AS item_id
      FROM rate.place_details pd
      JOIN rate.master_products mp
        ON mp.id = pd.master_id
       AND mp.status = 'published'
       AND mp.item_id IS NOT NULL
      JOIN rate.items i
        ON i.id = mp.item_id
       AND i.status = 'published'
       AND i.category_id = v_cat_id
      WHERE pd.province_code = v_province
        AND pd.district_code = v_district
    ) matched;
  END IF;

  RETURN COALESCE(v_ids, '{}'::uuid[]);
END $$;

COMMENT ON FUNCTION rate.get_place_item_ids_by_location(text, text, text) IS
  'Returns sorted distinct published rate.items IDs in a category matching province_code and optional district_code using idx_rate_place_details_province_district.';

CREATE OR REPLACE FUNCTION rate.get_chain_sector_facets()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_chain_cat_id uuid;
  v_result jsonb := '[]'::jsonb;
BEGIN
  SELECT c.id INTO v_chain_cat_id
  FROM rate.categories c
  WHERE c.slug = 'chains';

  IF v_chain_cat_id IS NULL THEN
    RETURN v_result;
  END IF;

  WITH linked AS (
    SELECT
      sc.slug AS sector_slug,
      sc.name AS sector_name,
      t.id AS chain_item_id,
      s.id AS branch_item_id
    FROM rate.items t
    JOIN rate.item_relations ir
      ON ir.relation_type = 'part_of_chain'
     AND ir.target_item_id = t.id
     AND ir.status = 'published'
    JOIN rate.items s
      ON s.id = ir.source_item_id
     AND s.status = 'published'
    JOIN rate.categories sc
      ON sc.id = s.category_id
    WHERE t.category_id = v_chain_cat_id
      AND t.status = 'published'
  ),
  grouped AS (
    SELECT
      l.sector_slug,
      l.sector_name,
      pg_catalog.count(DISTINCT l.chain_item_id)::integer AS chain_count,
      pg_catalog.count(DISTINCT l.branch_item_id)::integer AS branch_count
    FROM linked l
    GROUP BY l.sector_slug, l.sector_name
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'sector_slug', g.sector_slug,
        'sector_name', g.sector_name,
        'chain_count', g.chain_count,
        'branch_count', g.branch_count
      )
      ORDER BY g.chain_count DESC, g.branch_count DESC, g.sector_slug ASC
    ),
    '[]'::jsonb
  )
  INTO v_result
  FROM grouped g;

  RETURN v_result;
END $$;

COMMENT ON FUNCTION rate.get_chain_sector_facets() IS
  'Returns distinct branch sector facets (sector_slug, sector_name, chain_count, branch_count) derived from published part_of_chain relations into published chains items.';

CREATE OR REPLACE FUNCTION rate.get_chain_item_ids_by_sector(
  p_sector_slug text
)
RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sector_slug text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_sector_slug, ''))), '');
  v_chain_cat_id uuid;
  v_sector_cat_id uuid;
  v_ids uuid[] := '{}'::uuid[];
BEGIN
  IF v_sector_slug IS NULL THEN
    RETURN v_ids;
  END IF;

  SELECT c.id INTO v_chain_cat_id
  FROM rate.categories c
  WHERE c.slug = 'chains';

  SELECT c.id INTO v_sector_cat_id
  FROM rate.categories c
  WHERE c.slug = v_sector_slug;

  IF v_chain_cat_id IS NULL OR v_sector_cat_id IS NULL THEN
    RETURN v_ids;
  END IF;

  SELECT COALESCE(pg_catalog.array_agg(matched.chain_item_id ORDER BY matched.chain_item_id), '{}'::uuid[])
  INTO v_ids
  FROM (
    SELECT DISTINCT t.id AS chain_item_id
    FROM rate.items t
    JOIN rate.item_relations ir
      ON ir.relation_type = 'part_of_chain'
     AND ir.target_item_id = t.id
     AND ir.status = 'published'
    JOIN rate.items s
      ON s.id = ir.source_item_id
     AND s.status = 'published'
     AND s.category_id = v_sector_cat_id
    WHERE t.category_id = v_chain_cat_id
      AND t.status = 'published'
  ) matched;

  RETURN COALESCE(v_ids, '{}'::uuid[]);
END $$;

COMMENT ON FUNCTION rate.get_chain_item_ids_by_sector(text) IS
  'Returns sorted distinct published chains item IDs that have at least one published part_of_chain branch in p_sector_slug.';

-- 6. Least-privilege function grants & zero-authenticator ACL guard -----------

REVOKE ALL ON FUNCTION rate.is_sizeless_category_slug(text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_chain_branches(uuid, text, text, text, integer, integer)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_place_location_facets(text, text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_place_item_ids_by_location(text, text, text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_chain_sector_facets()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_chain_item_ids_by_sector(text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;

GRANT EXECUTE ON FUNCTION rate.is_sizeless_category_slug(text)
  TO service_role;
GRANT EXECUTE ON FUNCTION rate.get_chain_branches(uuid, text, text, text, integer, integer)
  TO anon, authenticated, rate_worker, service_role;
GRANT EXECUTE ON FUNCTION rate.get_place_location_facets(text, text)
  TO anon, authenticated, rate_worker, service_role;
GRANT EXECUTE ON FUNCTION rate.get_place_item_ids_by_location(text, text, text)
  TO anon, authenticated, rate_worker, service_role;
GRANT EXECUTE ON FUNCTION rate.get_chain_sector_facets()
  TO anon, authenticated, rate_worker, service_role;
GRANT EXECUTE ON FUNCTION rate.get_chain_item_ids_by_sector(text)
  TO anon, authenticated, rate_worker, service_role;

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
    'rate.is_sizeless_category_slug(text)',
    'rate.get_chain_branches(uuid, text, text, text, integer, integer)',
    'rate.get_place_location_facets(text, text)',
    'rate.get_place_item_ids_by_location(text, text, text)',
    'rate.get_chain_sector_facets()',
    'rate.get_chain_item_ids_by_sector(text)'
  ] LOOP
    v_proc_oid := pg_catalog.to_regprocedure(v_proc);
    IF v_proc_oid IS NOT NULL AND EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
      WHERE p.oid = v_proc_oid
        AND a.grantee = v_auth_oid
    ) THEN
      RAISE EXCEPTION 'authenticator EXECUTE privilege remains on function % (current_user=%)', v_proc, current_user;
    END IF;
  END LOOP;
END
$verify_zero_authenticator$;

COMMIT;
