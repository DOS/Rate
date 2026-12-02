-- =============================================================================
-- Migration: 20261218140000_rate_banks_and_facets.sql
-- Purpose (DOS/DOS.Me#2123): Phase 3A of Finance & Banking Organization Item
-- (/banks) & Related Items (issued_by) architecture for Rate.vn
-- (See DOS/Rate-Services#1442):
--   1. Seed canonical organization category `banks` ('Ngân hàng', icon
--      'landmark', display_order = 33, after `chains` = 32).
--   2. Register `'banks'` in rate.is_sizeless_category_slug(text) while
--      preserving all 28 existing slugs including `'chains'`.
--   3. Seed 5 bank-level rate.rating_criteria rows at criteria_version = 8
--      (safety 25 required, digital_experience 25, fees_transparency 20,
--      service_quality 15, product_ecosystem 15; sum = 100, required = 1;
--      historical versions untouched).
--   4. Ensure & verify rate.relation_types row `issued_by` has
--      allowed_source_categories = ARRAY['credit-cards', 'bank-savings'] and
--      allowed_target_categories = ARRAY['banks'].
--   5. Future-proof Wave 2 (`bank-branches` Place items): update
--      rate.relation_types row `part_of_chain` allowed_target_categories to
--      ARRAY['chains', 'banks'], and update rate.get_chain_branches(...)
--      target category check from c.slug = 'chains' to c.slug IN ('chains', 'banks')
--      while preserving all anti-oracle guards, p_district_code guard, 60/40
--      rating blend/sort, pagination, and zero authenticator grants.
--   6. Add 2 public read RPCs (STABLE SECURITY DEFINER SET search_path = ''):
--      - rate.get_bank_type_facets() -> jsonb array of { bank_type, count }
--      - rate.get_bank_item_ids_by_type(p_bank_type text) -> SETOF uuid
--        with strict allowlist ('state_owned', 'joint_stock', 'foreign',
--        'digital_bank'), anti-oracle published-only guards, and
--        search_items_v1 published-master parity (EXISTS published
--        rate.master_products).
--   7. Enforce least-privilege EXECUTE grants and verify zero authenticator
--      privileges across all new and updated functions.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17, and
-- standalone for conflict-free selective promotion from dev onto main.
--
-- Rollback reference (if needed prior to production traffic):
--   DROP FUNCTION IF EXISTS rate.get_bank_item_ids_by_type(text);
--   DROP FUNCTION IF EXISTS rate.get_bank_type_facets();
--   UPDATE rate.relation_types SET allowed_target_categories = ARRAY['chains']
--     WHERE code = 'part_of_chain';
--   -- Restore rate.get_chain_branches to c.slug = 'chains' from 20261217160000.
--   DELETE FROM rate.rating_criteria WHERE criteria_version = 8 AND category_slug = 'banks';
--   DELETE FROM rate.categories WHERE slug = 'banks';
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- 1. Canonical organization category `banks` ----------------------------------

INSERT INTO rate.categories (name, slug, icon, display_order)
VALUES ('Ngân hàng', 'banks', 'landmark', 33)
ON CONFLICT (slug) DO UPDATE
SET name = EXCLUDED.name,
    icon = EXCLUDED.icon,
    display_order = EXCLUDED.display_order;

-- 2. Register `banks` as a sizeless category slug -----------------------------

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
    'banks'
  ]);
$$;

-- 3. Bank-level rating criteria (criteria_version = 8) ------------------------
-- Weights sum to 100; exactly 1 required criterion (`safety`).
-- Labels live in DOS/Rate i18n:
--   safety             -> 'Uy tín & An toàn tài chính' / 'Trust & Financial Safety' (required)
--   digital_experience -> 'Ứng dụng ngân hàng số' / 'Digital Banking Experience'
--   fees_transparency  -> 'Phí dịch vụ & Minh bạch' / 'Fees & Transparency'
--   service_quality    -> 'Chất lượng CSKH & Hỗ trợ' / 'Customer Service & Support'
--   product_ecosystem  -> 'Hệ sinh thái sản phẩm & Ưu đãi' / 'Product Ecosystem & Perks'

INSERT INTO rate.rating_criteria (criteria_version, category_slug, key, weight, position, required)
VALUES
  (8, 'banks', 'safety', 25, 0, true),
  (8, 'banks', 'digital_experience', 25, 1, false),
  (8, 'banks', 'fees_transparency', 20, 2, false),
  (8, 'banks', 'service_quality', 15, 3, false),
  (8, 'banks', 'product_ecosystem', 15, 4, false)
ON CONFLICT (criteria_version, category_slug, key) DO UPDATE
SET weight = EXCLUDED.weight,
    position = EXCLUDED.position,
    required = EXCLUDED.required;

-- 4. Verify & enforce relation_types (`issued_by` and Wave 2 `part_of_chain`) -

INSERT INTO rate.relation_types (
  code,
  forward_label_vi,
  forward_label_en,
  reverse_label_vi,
  reverse_label_en,
  allowed_source_categories,
  allowed_target_categories,
  is_clickable_field,
  display_order
) VALUES (
  'issued_by',
  'Ngân hàng phát hành',
  'Issued By',
  'Sản phẩm tài chính phát hành',
  'Issued Financial Products',
  ARRAY['credit-cards', 'bank-savings'],
  ARRAY['banks'],
  true,
  4
)
ON CONFLICT (code) DO UPDATE
SET allowed_source_categories = EXCLUDED.allowed_source_categories,
    allowed_target_categories = EXCLUDED.allowed_target_categories
WHERE rate.relation_types.allowed_source_categories IS DISTINCT FROM EXCLUDED.allowed_source_categories
   OR rate.relation_types.allowed_target_categories IS DISTINCT FROM EXCLUDED.allowed_target_categories;

UPDATE rate.relation_types
SET allowed_target_categories = ARRAY['chains', 'banks']
WHERE code = 'part_of_chain'
  AND allowed_target_categories IS DISTINCT FROM ARRAY['chains', 'banks'];

DO $verify_relation_types$
DECLARE
  v_issued_sources text[];
  v_issued_targets text[];
  v_chain_targets text[];
BEGIN
  SELECT rt.allowed_source_categories, rt.allowed_target_categories
  INTO v_issued_sources, v_issued_targets
  FROM rate.relation_types rt
  WHERE rt.code = 'issued_by';

  IF v_issued_sources IS DISTINCT FROM ARRAY['credit-cards', 'bank-savings']
     OR v_issued_targets IS DISTINCT FROM ARRAY['banks'] THEN
    RAISE EXCEPTION 'rate.relation_types issued_by mismatch: sources=%, targets=%', v_issued_sources, v_issued_targets;
  END IF;

  SELECT rt.allowed_target_categories
  INTO v_chain_targets
  FROM rate.relation_types rt
  WHERE rt.code = 'part_of_chain';

  IF v_chain_targets IS DISTINCT FROM ARRAY['chains', 'banks'] THEN
    RAISE EXCEPTION 'rate.relation_types part_of_chain mismatch: targets=%', v_chain_targets;
  END IF;
END
$verify_relation_types$;

-- 5. Wave 2 prep: widen rate.get_chain_branches target check to chains + banks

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
  -- non-(chains|banks) items return the exact same empty payload.
  IF NOT EXISTS (
    SELECT 1
    FROM rate.items i
    JOIN rate.categories c ON c.id = i.category_id
    WHERE i.id = p_chain_item_id
      AND i.status = 'published'
      AND c.slug IN ('chains', 'banks')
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
  'Returns paginated, location-filterable published branches linked via part_of_chain to a published chains or banks Item, with province/district facets and totals.';

-- 6. Public Bank Type Facet & Filter RPCs -------------------------------------

CREATE OR REPLACE FUNCTION rate.get_bank_type_facets()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_banks_cat_id uuid;
  v_result jsonb := '[]'::jsonb;
BEGIN
  SELECT c.id INTO v_banks_cat_id
  FROM rate.categories c
  WHERE c.slug = 'banks';

  IF v_banks_cat_id IS NULL THEN
    RETURN v_result;
  END IF;

  -- Canonical location is i.specifications->'custom_fields'->>'bank_type';
  -- fall back to the preferred published variant when item specifications do
  -- not carry bank_type yet, while requiring at least one published master
  -- product (search_items_v1 parity).
  WITH bank_rows AS (
    SELECT
      i.id AS item_id,
      COALESCE(
        CASE
          WHEN pg_catalog.jsonb_typeof(i.specifications->'custom_fields'->'bank_type') = 'string'
            THEN NULLIF(pg_catalog.lower(pg_catalog.btrim(i.specifications->'custom_fields'->>'bank_type')), '')
          ELSE NULL
        END,
        (
          SELECT NULLIF(pg_catalog.lower(pg_catalog.btrim(mp.specifications->'custom_fields'->>'bank_type')), '')
          FROM rate.master_products mp
          WHERE mp.item_id = i.id
            AND mp.status = 'published'
            AND pg_catalog.jsonb_typeof(mp.specifications->'custom_fields'->'bank_type') = 'string'
            AND NULLIF(pg_catalog.lower(pg_catalog.btrim(mp.specifications->'custom_fields'->>'bank_type')), '') IS NOT NULL
          ORDER BY (mp.id = i.default_variant_id) DESC NULLS LAST, mp.created_at ASC, mp.id ASC
          LIMIT 1
        )
      ) AS bank_type
    FROM rate.items i
    WHERE i.category_id = v_banks_cat_id
      AND i.status = 'published'
      AND EXISTS (
        SELECT 1
        FROM rate.master_products mp_pub
        WHERE mp_pub.item_id = i.id
          AND mp_pub.status = 'published'
      )
  ),
  grouped AS (
    SELECT
      br.bank_type,
      pg_catalog.count(DISTINCT br.item_id)::integer AS cnt
    FROM bank_rows br
    WHERE br.bank_type = ANY (ARRAY['state_owned', 'joint_stock', 'foreign', 'digital_bank'])
    GROUP BY br.bank_type
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'bank_type', g.bank_type,
        'count', g.cnt
      )
      ORDER BY g.cnt DESC, g.bank_type ASC
    ),
    '[]'::jsonb
  )
  INTO v_result
  FROM grouped g;

  RETURN COALESCE(v_result, '[]'::jsonb);
END $$;

COMMENT ON FUNCTION rate.get_bank_type_facets() IS
  'Returns distinct bank_type facets ({ bank_type, count }) for published banks items with at least one published master_product across the canonical allowlist (state_owned, joint_stock, foreign, digital_bank).';

CREATE OR REPLACE FUNCTION rate.get_bank_item_ids_by_type(
  p_bank_type text
)
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_bank_type text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_bank_type, ''))), '');
  v_banks_cat_id uuid;
BEGIN
  -- Strict allowlist + anti-oracle: invalid, blank, or unmatched inputs
  -- return an empty set identically to missing/unpublished items.
  IF v_bank_type IS NULL
     OR NOT (v_bank_type = ANY (ARRAY['state_owned', 'joint_stock', 'foreign', 'digital_bank'])) THEN
    RETURN;
  END IF;

  SELECT c.id INTO v_banks_cat_id
  FROM rate.categories c
  WHERE c.slug = 'banks';

  IF v_banks_cat_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT i.id
  FROM rate.items i
  WHERE i.category_id = v_banks_cat_id
    AND i.status = 'published'
    AND EXISTS (
      SELECT 1
      FROM rate.master_products mp_pub
      WHERE mp_pub.item_id = i.id
        AND mp_pub.status = 'published'
    )
    AND COALESCE(
      CASE
        WHEN pg_catalog.jsonb_typeof(i.specifications->'custom_fields'->'bank_type') = 'string'
          THEN NULLIF(pg_catalog.lower(pg_catalog.btrim(i.specifications->'custom_fields'->>'bank_type')), '')
        ELSE NULL
      END,
      (
        SELECT NULLIF(pg_catalog.lower(pg_catalog.btrim(mp.specifications->'custom_fields'->>'bank_type')), '')
        FROM rate.master_products mp
        WHERE mp.item_id = i.id
          AND mp.status = 'published'
          AND pg_catalog.jsonb_typeof(mp.specifications->'custom_fields'->'bank_type') = 'string'
          AND NULLIF(pg_catalog.lower(pg_catalog.btrim(mp.specifications->'custom_fields'->>'bank_type')), '') IS NOT NULL
        ORDER BY (mp.id = i.default_variant_id) DESC NULLS LAST, mp.created_at ASC, mp.id ASC
        LIMIT 1
      )
    ) = v_bank_type
  ORDER BY i.id ASC;
END $$;

COMMENT ON FUNCTION rate.get_bank_item_ids_by_type(text) IS
  'Returns sorted distinct published banks item IDs (with at least one published master_product) matching p_bank_type within the strict allowlist (state_owned, joint_stock, foreign, digital_bank).';

-- 7. Least-privilege function grants & zero-authenticator ACL guard -----------

REVOKE ALL ON FUNCTION rate.is_sizeless_category_slug(text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_chain_branches(uuid, text, text, text, integer, integer)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_bank_type_facets()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_bank_item_ids_by_type(text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;

GRANT EXECUTE ON FUNCTION rate.is_sizeless_category_slug(text)
  TO service_role;
GRANT EXECUTE ON FUNCTION rate.get_chain_branches(uuid, text, text, text, integer, integer)
  TO anon, authenticated, rate_worker, service_role;
GRANT EXECUTE ON FUNCTION rate.get_bank_type_facets()
  TO anon, authenticated, service_role, rate_worker;
GRANT EXECUTE ON FUNCTION rate.get_bank_item_ids_by_type(text)
  TO anon, authenticated, service_role, rate_worker;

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
    'rate.get_bank_type_facets()',
    'rate.get_bank_item_ids_by_type(text)'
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
