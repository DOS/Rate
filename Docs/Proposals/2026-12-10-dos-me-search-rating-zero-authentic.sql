-- PROPOSAL (not a migration). DOS/Rate#3525 (Refs #3518): the catalog search RPCs rank and filter on
-- the marketplace average only when reviews stand behind it.
-- Target ledger: DOS-Me/supabase/migrations/ (preview, then beta, then prod). Zero DDL on the shared
-- prod Supabase from DOS/Rate (AGENTS.md 0.1). Idempotent: both statements are CREATE OR REPLACE
-- FUNCTION; same signature, return type, SECURITY INVOKER, search_path, plan_cache_mode, paging and
-- grants as the deployed functions (read with pg_get_functiondef on 2026-12-10), so no grant is
-- touched and no table, index or data changes.
--
-- Before: the `shown` rating of rate.search_master_products and rate.search_items_v1 falls back to
-- average_rating (rating_score, then user_rating_weighted, then average_rating) with no check on the
-- review count. A row with authentic_review_count = 0 (every review filtered out) or total_reviews =
-- 0 and a marketplace average of 5.0 passed "4+ stars" and sorted as 5 stars, while every page shows
-- it as unrated (web: resolveMarketplaceAverageRating5, DOS/Rate#2872 and #3518).
-- After: the average_rating branch also needs total_reviews > 0 and COALESCE(authentic_review_count,
-- 1) > 0, which is the web rule: a missing authentic count keeps the old result; a missing or zero
-- total_reviews has no star. rating_score and user_rating_weighted are untouched.
-- Today no published row takes the average_rating branch (read-only count, 2026-12-10: 0 masters, 0
-- items), so the change moves no live result; it closes the gap for the next row that does.
-- Verify: 2026-12-10-dos-me-search-rating-zero-authentic-verify.sql (V1 to V5 return 0).
-- Rollback: 2026-12-10-dos-me-search-rating-zero-authentic-rollback.sql (the deployed bodies).
-- Test: node scripts/test-search-rating-zero-authentic-proposal.mjs (needs Docker).

CREATE OR REPLACE FUNCTION rate.search_master_products(
  p_category_id UUID DEFAULT NULL,
  p_brands TEXT[] DEFAULT NULL,
  p_search TEXT DEFAULT NULL,
  p_min_price NUMERIC DEFAULT NULL,
  p_max_price NUMERIC DEFAULT NULL,
  p_min_rating NUMERIC DEFAULT NULL,
  p_ram_gb INTEGER[] DEFAULT NULL,
  p_storage_gb INTEGER[] DEFAULT NULL,
  p_min_battery_mah INTEGER DEFAULT NULL,
  p_min_refresh_rate_hz INTEGER DEFAULT NULL,
  p_min_fast_charging_w INTEGER DEFAULT NULL,
  p_has_5g BOOLEAN DEFAULT NULL,
  p_has_nfc BOOLEAN DEFAULT NULL,
  p_max_screen_size_inch NUMERIC DEFAULT NULL,
  p_sort TEXT DEFAULT 'default',
  p_limit INTEGER DEFAULT 200,
  p_offset INTEGER DEFAULT 0
)
RETURNS SETOF rate.master_products
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
SET plan_cache_mode = 'force_custom_plan'
AS $$
BEGIN
  RETURN QUERY
  SELECT m.*
  FROM rate.master_products m
  CROSS JOIN LATERAL (
    SELECT
      pg_catalog.regexp_replace(COALESCE(m.specifications #>> '{display,refresh_rate_hz}', ''), '[^0-9.]', '', 'g') AS refresh_rate_hz,
      pg_catalog.regexp_replace(COALESCE(m.specifications #>> '{battery,fast_charging_w}', ''), '[^0-9.]', '', 'g') AS fast_charging_w,
      pg_catalog.regexp_replace(COALESCE(m.specifications #>> '{display,size_inch}', ''), '[^0-9.]', '', 'g') AS size_inch
  ) spec
  -- The rating the pages show (DOS/Rate#1545): rating_score, else the weighted user rating, else
  -- the marketplace average, each on 0-5 as resolveCompareEffectiveUserRating reads it. NULL when
  -- the product has none. The marketplace average counts only when reviews stand behind it
  -- (DOS/Rate#2872, #3518, #3525): total_reviews above 0 and authentic_review_count not 0, as
  -- resolveMarketplaceAverageRating5 reads it. A missing authentic count keeps the old result.
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN m.rating_score > 0 AND m.rating_score <= 5 THEN m.rating_score
      ELSE COALESCE(
        CASE WHEN m.user_rating_weighted > 0 AND m.user_rating_weighted <= 100 THEN pg_catalog.round(
          CASE
            WHEN m.user_rating_weighted > 10 THEN m.user_rating_weighted / 20
            WHEN m.user_rating_weighted > 5 THEN m.user_rating_weighted / 2
            ELSE m.user_rating_weighted
          END, 2) END,
        CASE WHEN m.average_rating > 0 AND m.average_rating <= 100
              AND m.total_reviews > 0 AND COALESCE(m.authentic_review_count, 1) > 0 THEN pg_catalog.round(
          CASE
            WHEN m.average_rating > 10 THEN m.average_rating / 20
            WHEN m.average_rating > 5 THEN m.average_rating / 2
            ELSE m.average_rating
          END, 2) END
      )
    END AS rating_5
  ) shown
  WHERE m.status = 'published'
    AND (p_category_id IS NULL OR m.category_id = p_category_id)
    AND (
      p_brands IS NULL
      OR cardinality(p_brands) = 0
      OR pg_catalog.lower(pg_catalog.btrim(m.brand)) = ANY (
        SELECT pg_catalog.lower(pg_catalog.btrim(b)) FROM unnest(p_brands) AS b
      )
    )
    AND (
      p_search IS NULL
      OR pg_catalog.btrim(p_search) = ''
      OR (
        -- Same expression as idx_master_products_search_full_trgm.
        (
          COALESCE(m.brand, '') || ' ' ||
          COALESCE(m.name, '') || ' ' ||
          COALESCE(m.model, '') || ' ' ||
          COALESCE(m.model_key, '') || ' ' ||
          COALESCE(m.variant_name, '') || ' ' ||
          COALESCE(m.key_specs ->> 'chip', '') || ' ' ||
          COALESCE(m.specifications #>> '{hardware,chipset}', '')
        ) ILIKE '%' || pg_catalog.regexp_replace(pg_catalog.btrim(p_search), '([%_\\])', '\\\1', 'g') || '%' ESCAPE '\'
      )
    )
    AND (p_min_price IS NULL OR p_min_price <= 0 OR m.min_price >= p_min_price)
    AND (p_max_price IS NULL OR p_max_price <= 0 OR m.min_price <= p_max_price)
    AND (
      p_min_rating IS NULL
      OR p_min_rating <= 0
      -- At one decimal, as the pages show it: 4.46 shows 4.5 and passes 4.5.
      OR pg_catalog.round(COALESCE(shown.rating_5, 0), 1) >= p_min_rating
    )
    AND (p_ram_gb IS NULL OR cardinality(p_ram_gb) = 0 OR m.ram_gb = ANY (p_ram_gb))
    AND (p_storage_gb IS NULL OR cardinality(p_storage_gb) = 0 OR m.storage_gb = ANY (p_storage_gb))
    AND (p_min_battery_mah IS NULL OR p_min_battery_mah <= 0 OR m.battery_mah >= p_min_battery_mah)
    AND (
      p_min_refresh_rate_hz IS NULL
      OR p_min_refresh_rate_hz <= 0
      OR COALESCE(
        CASE WHEN spec.refresh_rate_hz ~ '^([0-9]+\.?[0-9]*|\.[0-9]+)$' THEN spec.refresh_rate_hz::NUMERIC END,
        0
      ) >= p_min_refresh_rate_hz
      OR COALESCE(m.key_specs ->> 'screen', '') ILIKE '%120hz%'
      OR COALESCE(m.key_specs ->> 'screen', '') ILIKE '%144hz%'
    )
    AND (
      p_min_fast_charging_w IS NULL
      OR p_min_fast_charging_w <= 0
      OR COALESCE(
        CASE WHEN spec.fast_charging_w ~ '^([0-9]+\.?[0-9]*|\.[0-9]+)$' THEN spec.fast_charging_w::NUMERIC END,
        0
      ) >= p_min_fast_charging_w
    )
    AND (p_has_5g IS NULL OR p_has_5g = false OR m.has_5g = true)
    AND (
      p_has_nfc IS NULL
      OR p_has_nfc = false
      OR (m.specifications -> 'connectivity' ->> 'nfc') = 'true'
    )
    AND (
      p_max_screen_size_inch IS NULL
      OR p_max_screen_size_inch <= 0
      OR COALESCE(
        m.screen_size_inch,
        CASE WHEN spec.size_inch ~ '^([0-9]+\.?[0-9]*|\.[0-9]+)$' THEN spec.size_inch::NUMERIC END
      ) <= p_max_screen_size_inch
    )
  ORDER BY
    CASE WHEN p_sort = 'price_asc' THEN m.min_price END ASC NULLS LAST,
    CASE WHEN p_sort = 'price_desc' THEN m.min_price END DESC NULLS LAST,
    CASE WHEN p_sort = 'merchants_desc' THEN m.merchant_count END DESC NULLS LAST,
    CASE WHEN p_sort = 'rating_desc' THEN COALESCE(shown.rating_5, 0) END DESC NULLS LAST,
    m.created_at DESC,
    m.id ASC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500))
  OFFSET GREATEST(0, COALESCE(p_offset, 0));
END;
$$;

CREATE OR REPLACE FUNCTION rate.search_items_v1(
  p_category_id UUID DEFAULT NULL,
  p_brands TEXT[] DEFAULT NULL,
  p_search TEXT DEFAULT NULL,
  p_min_price NUMERIC DEFAULT NULL,
  p_max_price NUMERIC DEFAULT NULL,
  p_min_rating NUMERIC DEFAULT NULL,
  p_storage_gb INTEGER[] DEFAULT NULL,
  p_has_5g BOOLEAN DEFAULT NULL,
  p_sort TEXT DEFAULT 'default',
  p_limit INTEGER DEFAULT 24,
  p_offset INTEGER DEFAULT 0,
  p_entity_type TEXT DEFAULT NULL
)
RETURNS TABLE (
  item_id UUID,
  item_key TEXT,
  slug TEXT,
  name TEXT,
  brand TEXT,
  model TEXT,
  category_id UUID,
  thumbnail TEXT,
  min_price NUMERIC,
  max_price NUMERIC,
  matching_min_price NUMERIC,
  matching_max_price NUMERIC,
  price_variant_count INTEGER,
  merchant_count INTEGER,
  listing_count INTEGER,
  user_rating_weighted NUMERIC,
  authentic_review_count INTEGER,
  expert_rating NUMERIC,
  average_rating NUMERIC,
  total_reviews INTEGER,
  default_variant_id UUID,
  representative_variant_id UUID,
  representative_variant_slug TEXT,
  variant_keys TEXT[],
  matching_variant_keys TEXT[],
  chips JSONB,
  created_at TIMESTAMPTZ,
  total_count BIGINT,
  entity_type TEXT,
  rating_score NUMERIC,
  rating_weight_sum NUMERIC,
  criteria_scores JSONB
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
SET plan_cache_mode = 'force_custom_plan'
AS $$
DECLARE
  v_clean_search TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_search, '')), '');
  v_clean_entity_type TEXT := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_entity_type, ''))), '');
BEGIN
  IF v_clean_search IS NOT NULL THEN
    RETURN QUERY
    WITH matching_search_items AS (
      SELECT i.id
      FROM rate.items i
      WHERE i.status = 'published'
        AND (
          COALESCE(i.brand, '') || ' ' ||
          COALESCE(i.name, '') || ' ' ||
          COALESCE(i.model, '') || ' ' ||
          COALESCE(i.item_key, '') || ' ' ||
          COALESCE(i.key_specs ->> 'chip', '') || ' ' ||
          COALESCE(i.specifications #>> '{hardware,chipset}', '')
        ) ILIKE '%' || pg_catalog.regexp_replace(pg_catalog.btrim(p_search), '([%_\\])', '\\\1', 'g') || '%' ESCAPE '\'
      UNION
      SELECT sm.item_id
      FROM rate.master_products sm
      WHERE sm.status = 'published'
        AND sm.item_id IS NOT NULL
        AND (
          COALESCE(sm.brand, '') || ' ' ||
          COALESCE(sm.name, '') || ' ' ||
          COALESCE(sm.model, '') || ' ' ||
          COALESCE(sm.model_key, '') || ' ' ||
          COALESCE(sm.variant_name, '') || ' ' ||
          COALESCE(sm.key_specs ->> 'chip', '') || ' ' ||
          COALESCE(sm.specifications #>> '{hardware,chipset}', '')
        ) ILIKE '%' || pg_catalog.regexp_replace(pg_catalog.btrim(p_search), '([%_\\])', '\\\1', 'g') || '%' ESCAPE '\'
    ),
    v AS (
      SELECT m.id, m.slug, m.item_id, m.variant_key, m.min_price, m.max_price, m.storage_gb, m.sort_order,
             COALESCE(
               (p_storage_gb IS NULL OR pg_catalog.cardinality(p_storage_gb) = 0 OR m.storage_gb = ANY (p_storage_gb))
               AND (p_has_5g IS NULL OR p_has_5g = false OR m.has_5g = true),
               false
             ) AS matching
      FROM rate.master_products m
      WHERE m.status = 'published'
        AND m.item_id IS NOT NULL
        AND m.item_id IN (SELECT si.id FROM matching_search_items si)
    ),
    per_item AS (
      SELECT
        v.item_id,
        pg_catalog.array_agg(v.variant_key ORDER BY v.sort_order NULLS LAST, v.storage_gb NULLS LAST, v.variant_key)
          AS variant_keys,
        pg_catalog.array_agg(v.variant_key ORDER BY v.sort_order NULLS LAST, v.storage_gb NULLS LAST, v.variant_key)
          FILTER (WHERE v.matching) AS matching_variant_keys,
        pg_catalog.min(v.min_price) FILTER (WHERE v.matching AND v.min_price > 0) AS matching_min_price,
        pg_catalog.max(GREATEST(v.max_price, v.min_price)) FILTER (WHERE v.matching AND v.min_price > 0) AS matching_max_price,
        (pg_catalog.array_agg(
          v.id ORDER BY (v.min_price > 0) DESC NULLS LAST, v.min_price NULLS LAST,
                        v.sort_order NULLS LAST, v.storage_gb NULLS LAST, v.variant_key
        ) FILTER (WHERE v.matching))[1] AS representative_variant_id,
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'variant_id', v.id, 'variant_key', v.variant_key, 'slug', v.slug,
            'storage_gb', v.storage_gb, 'min_price', NULLIF(v.min_price, 0), 'matching', v.matching
          )
          ORDER BY v.sort_order NULLS LAST, v.storage_gb NULLS LAST, v.variant_key
        ) AS chips
      FROM v
      GROUP BY v.item_id
    ),
    matched AS (
      SELECT i.*, p.variant_keys, p.matching_variant_keys, p.matching_min_price, p.matching_max_price,
             p.representative_variant_id, p.chips, shown.rating_5
      FROM rate.items i
      JOIN matching_search_items si ON si.id = i.id
      JOIN per_item p ON p.item_id = i.id
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN i.rating_score > 0 AND i.rating_score <= 5 THEN i.rating_score
          ELSE COALESCE(
            CASE WHEN i.user_rating_weighted > 0 AND i.user_rating_weighted <= 100 THEN pg_catalog.round(
              CASE
                WHEN i.user_rating_weighted > 10 THEN i.user_rating_weighted / 20
                WHEN i.user_rating_weighted > 5 THEN i.user_rating_weighted / 2
                ELSE i.user_rating_weighted
              END, 2) END,
            CASE WHEN i.average_rating > 0 AND i.average_rating <= 100
              AND i.total_reviews > 0 AND COALESCE(i.authentic_review_count, 1) > 0 THEN pg_catalog.round(
              CASE
                WHEN i.average_rating > 10 THEN i.average_rating / 20
                WHEN i.average_rating > 5 THEN i.average_rating / 2
                ELSE i.average_rating
              END, 2) END
          )
        END AS rating_5
      ) shown
      WHERE i.status = 'published'
        AND p.matching_variant_keys IS NOT NULL
        AND (p_category_id IS NULL OR i.category_id = p_category_id)
        AND (v_clean_entity_type IS NULL OR i.entity_type = v_clean_entity_type)
        AND (
          p_brands IS NULL
          OR pg_catalog.cardinality(p_brands) = 0
          OR pg_catalog.lower(pg_catalog.btrim(i.brand)) = ANY (
            SELECT pg_catalog.lower(pg_catalog.btrim(b)) FROM unnest(p_brands) AS b
          )
        )
        AND (p_min_price IS NULL OR p_min_price <= 0 OR p.matching_min_price >= p_min_price)
        AND (p_max_price IS NULL OR p_max_price <= 0 OR p.matching_min_price <= p_max_price)
        AND (
          p_min_rating IS NULL
          OR p_min_rating <= 0
          OR pg_catalog.round(COALESCE(shown.rating_5, 0), 1) >= p_min_rating
        )
    )
    SELECT
      m.id, m.item_key, m.slug, m.name, m.brand, m.model, m.category_id,
      COALESCE(m.thumbnail, m.images[1]),
      m.min_price, m.max_price, m.matching_min_price, m.matching_max_price, m.price_variant_count,
      m.merchant_count, m.listing_count, m.user_rating_weighted, m.authentic_review_count,
      m.expert_rating, m.average_rating, m.total_reviews, m.default_variant_id,
      m.representative_variant_id, rv.slug,
      m.variant_keys, m.matching_variant_keys, m.chips, m.created_at,
      pg_catalog.count(*) OVER (),
      m.entity_type, m.rating_score, m.rating_weight_sum, m.criteria_scores
    FROM matched m
    LEFT JOIN rate.master_products rv ON rv.id = m.representative_variant_id
    ORDER BY
      CASE WHEN p_sort = 'price_asc' THEN m.matching_min_price END ASC NULLS LAST,
      CASE WHEN p_sort = 'price_desc' THEN m.matching_min_price END DESC NULLS LAST,
      CASE WHEN p_sort = 'merchants_desc' THEN m.merchant_count END DESC NULLS LAST,
      CASE WHEN p_sort = 'rating_desc' THEN COALESCE(m.rating_5, 0) END DESC NULLS LAST,
      m.created_at DESC,
      m.id ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 24), 200))
    OFFSET GREATEST(0, COALESCE(p_offset, 0));
  ELSE
    RETURN QUERY
    WITH v AS (
      SELECT m.id, m.slug, m.item_id, m.variant_key, m.min_price, m.max_price, m.storage_gb, m.sort_order,
             COALESCE(
               (p_storage_gb IS NULL OR pg_catalog.cardinality(p_storage_gb) = 0 OR m.storage_gb = ANY (p_storage_gb))
               AND (p_has_5g IS NULL OR p_has_5g = false OR m.has_5g = true),
               false
             ) AS matching
      FROM rate.master_products m
      JOIN rate.items fi ON fi.id = m.item_id
      WHERE m.status = 'published'
        AND fi.status = 'published'
        AND (p_category_id IS NULL OR fi.category_id = p_category_id)
        AND (v_clean_entity_type IS NULL OR fi.entity_type = v_clean_entity_type)
        AND (
          p_brands IS NULL
          OR pg_catalog.cardinality(p_brands) = 0
          OR pg_catalog.lower(pg_catalog.btrim(fi.brand)) = ANY (
            SELECT pg_catalog.lower(pg_catalog.btrim(b)) FROM unnest(p_brands) AS b
          )
        )
    ),
    per_item AS (
      SELECT
        v.item_id,
        pg_catalog.array_agg(v.variant_key ORDER BY v.sort_order NULLS LAST, v.storage_gb NULLS LAST, v.variant_key)
          AS variant_keys,
        pg_catalog.array_agg(v.variant_key ORDER BY v.sort_order NULLS LAST, v.storage_gb NULLS LAST, v.variant_key)
          FILTER (WHERE v.matching) AS matching_variant_keys,
        pg_catalog.min(v.min_price) FILTER (WHERE v.matching AND v.min_price > 0) AS matching_min_price,
        pg_catalog.max(GREATEST(v.max_price, v.min_price)) FILTER (WHERE v.matching AND v.min_price > 0) AS matching_max_price,
        (pg_catalog.array_agg(
          v.id ORDER BY (v.min_price > 0) DESC NULLS LAST, v.min_price NULLS LAST,
                        v.sort_order NULLS LAST, v.storage_gb NULLS LAST, v.variant_key
        ) FILTER (WHERE v.matching))[1] AS representative_variant_id,
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'variant_id', v.id, 'variant_key', v.variant_key, 'slug', v.slug,
            'storage_gb', v.storage_gb, 'min_price', NULLIF(v.min_price, 0), 'matching', v.matching
          )
          ORDER BY v.sort_order NULLS LAST, v.storage_gb NULLS LAST, v.variant_key
        ) AS chips
      FROM v
      GROUP BY v.item_id
    ),
    matched AS (
      SELECT i.*, p.variant_keys, p.matching_variant_keys, p.matching_min_price, p.matching_max_price,
             p.representative_variant_id, p.chips, shown.rating_5
      FROM rate.items i
      JOIN per_item p ON p.item_id = i.id
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN i.rating_score > 0 AND i.rating_score <= 5 THEN i.rating_score
          ELSE COALESCE(
            CASE WHEN i.user_rating_weighted > 0 AND i.user_rating_weighted <= 100 THEN pg_catalog.round(
              CASE
                WHEN i.user_rating_weighted > 10 THEN i.user_rating_weighted / 20
                WHEN i.user_rating_weighted > 5 THEN i.user_rating_weighted / 2
                ELSE i.user_rating_weighted
              END, 2) END,
            CASE WHEN i.average_rating > 0 AND i.average_rating <= 100
              AND i.total_reviews > 0 AND COALESCE(i.authentic_review_count, 1) > 0 THEN pg_catalog.round(
              CASE
                WHEN i.average_rating > 10 THEN i.average_rating / 20
                WHEN i.average_rating > 5 THEN i.average_rating / 2
                ELSE i.average_rating
              END, 2) END
          )
        END AS rating_5
      ) shown
      WHERE i.status = 'published'
        AND p.matching_variant_keys IS NOT NULL
        AND (p_category_id IS NULL OR i.category_id = p_category_id)
        AND (v_clean_entity_type IS NULL OR i.entity_type = v_clean_entity_type)
        AND (
          p_brands IS NULL
          OR pg_catalog.cardinality(p_brands) = 0
          OR pg_catalog.lower(pg_catalog.btrim(i.brand)) = ANY (
            SELECT pg_catalog.lower(pg_catalog.btrim(b)) FROM unnest(p_brands) AS b
          )
        )
        AND (p_min_price IS NULL OR p_min_price <= 0 OR p.matching_min_price >= p_min_price)
        AND (p_max_price IS NULL OR p_max_price <= 0 OR p.matching_min_price <= p_max_price)
        AND (
          p_min_rating IS NULL
          OR p_min_rating <= 0
          OR pg_catalog.round(COALESCE(shown.rating_5, 0), 1) >= p_min_rating
        )
    )
    SELECT
      m.id, m.item_key, m.slug, m.name, m.brand, m.model, m.category_id,
      COALESCE(m.thumbnail, m.images[1]),
      m.min_price, m.max_price, m.matching_min_price, m.matching_max_price, m.price_variant_count,
      m.merchant_count, m.listing_count, m.user_rating_weighted, m.authentic_review_count,
      m.expert_rating, m.average_rating, m.total_reviews, m.default_variant_id,
      m.representative_variant_id, rv.slug,
      m.variant_keys, m.matching_variant_keys, m.chips, m.created_at,
      pg_catalog.count(*) OVER (),
      m.entity_type, m.rating_score, m.rating_weight_sum, m.criteria_scores
    FROM matched m
    LEFT JOIN rate.master_products rv ON rv.id = m.representative_variant_id
    ORDER BY
      CASE WHEN p_sort = 'price_asc' THEN m.matching_min_price END ASC NULLS LAST,
      CASE WHEN p_sort = 'price_desc' THEN m.matching_min_price END DESC NULLS LAST,
      CASE WHEN p_sort = 'merchants_desc' THEN m.merchant_count END DESC NULLS LAST,
      CASE WHEN p_sort = 'rating_desc' THEN COALESCE(m.rating_5, 0) END DESC NULLS LAST,
      m.created_at DESC,
      m.id ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 24), 200))
    OFFSET GREATEST(0, COALESCE(p_offset, 0));
  END IF;
END;
$$;
