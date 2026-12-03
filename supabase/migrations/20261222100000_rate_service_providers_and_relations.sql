-- =============================================================================
-- Migration: 20261222100000_rate_service_providers_and_relations.sql
-- Purpose (DOS/DOS.Me#2156): Wave 3 Phase 5A of Digital Service Providers
-- (/hosting-providers and /telecom-providers) Related Items architecture for
-- Rate.vn (See DOS/Rate-Services#1464 / PR #1465):
--   1. Seed canonical organization categories in rate.categories:
--      - `hosting-providers` ('Nhà cung cấp Hosting & Cloud', icon 'server',
--        display_order = 35)
--      - `telecom-providers` ('Nhà mạng & Viễn thông', icon 'wifi',
--        display_order = 36)
--      (English/Czech labels live in DOS/Rate i18n; entity_type = 'organization'
--      lives on rate.items / rate.master_products.)
--   2. Register `'hosting-providers'` and `'telecom-providers'` in
--      rate.is_sizeless_category_slug(text) (30 -> 32 slugs, preserving all 30
--      existing slugs), enforcing service_role-only EXECUTE ACL.
--   3. Seed 5 rating criteria per category in rate.rating_criteria at
--      criteria_version = 8 (sum = 100, required = 1 each; historical versions
--      untouched).
--   4. Upsert `provided_by` (display_order = 7) in rate.relation_types with
--      allowed_source_categories = ARRAY['vps-hosting', 'internet-telecom'] and
--      allowed_target_categories = ARRAY['hosting-providers', 'telecom-providers'],
--      and enforce relation_types category boundaries via trigger on
--      rate.item_relations.
--   5. Add 4 anti-oracle published-only facet and filter RPCs
--      (STABLE SECURITY DEFINER SET search_path = ''), sharing one internal
--      helper rate.published_provider_types_by_category(...):
--      - rate.get_hosting_provider_type_facets()
--          -> TABLE(provider_type text, item_count bigint)
--      - rate.get_hosting_provider_item_ids_by_type(p_provider_type text)
--          -> TABLE(item_id uuid)
--      - rate.get_telecom_provider_type_facets()
--          -> TABLE(provider_type text, item_count bigint)
--      - rate.get_telecom_provider_item_ids_by_type(p_provider_type text)
--          -> TABLE(item_id uuid)
--   6. Enforce least-privilege EXECUTE grants and verify zero authenticator
--      privileges across every new and updated function.
--
-- Replay-safe: safe to execute twice consecutively on PostgreSQL 17, and
-- standalone for conflict-free selective promotion from dev onto main.
--
-- Rollback reference (if needed prior to production traffic):
--   DROP FUNCTION IF EXISTS rate.get_telecom_provider_item_ids_by_type(text);
--   DROP FUNCTION IF EXISTS rate.get_telecom_provider_type_facets();
--   DROP FUNCTION IF EXISTS rate.get_hosting_provider_item_ids_by_type(text);
--   DROP FUNCTION IF EXISTS rate.get_hosting_provider_type_facets();
--   DROP FUNCTION IF EXISTS rate.published_provider_types_by_category(text, text, text[]);
--   DROP TRIGGER IF EXISTS trg_item_relations_enforce_categories ON rate.item_relations;
--   DROP FUNCTION IF EXISTS rate.enforce_item_relation_categories();
--   DELETE FROM rate.relation_types WHERE code = 'provided_by';
--   DELETE FROM rate.rating_criteria
--     WHERE criteria_version = 8
--       AND category_slug IN ('hosting-providers', 'telecom-providers');
--   -- Restore rate.is_sizeless_category_slug(text) from 20261219100000.
--   DELETE FROM rate.categories
--     WHERE slug IN ('hosting-providers', 'telecom-providers');
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- 1. Canonical organization categories (`hosting-providers`, `telecom-providers`)

INSERT INTO rate.categories (name, slug, icon, display_order)
VALUES
  ('Nhà cung cấp Hosting & Cloud', 'hosting-providers', 'server', 35),
  ('Nhà mạng & Viễn thông', 'telecom-providers', 'wifi', 36)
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
  v_hosting record;
  v_telecom record;
BEGIN
  SELECT c.name, c.icon, c.display_order
  INTO v_hosting
  FROM rate.categories c
  WHERE c.slug = 'hosting-providers';

  IF NOT FOUND
     OR v_hosting.name IS DISTINCT FROM 'Nhà cung cấp Hosting & Cloud'
     OR v_hosting.icon IS DISTINCT FROM 'server'
     OR v_hosting.display_order IS DISTINCT FROM 35 THEN
    RAISE EXCEPTION 'rate.categories hosting-providers mismatch: %', v_hosting;
  END IF;

  SELECT c.name, c.icon, c.display_order
  INTO v_telecom
  FROM rate.categories c
  WHERE c.slug = 'telecom-providers';

  IF NOT FOUND
     OR v_telecom.name IS DISTINCT FROM 'Nhà mạng & Viễn thông'
     OR v_telecom.icon IS DISTINCT FROM 'wifi'
     OR v_telecom.display_order IS DISTINCT FROM 36 THEN
    RAISE EXCEPTION 'rate.categories telecom-providers mismatch: %', v_telecom;
  END IF;
END
$verify_categories$;

-- 2. Register both slugs in rate.is_sizeless_category_slug(text) (30 -> 32) ---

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
    'telecom-providers'
  ]);
$$;

-- 3. Service-provider rating criteria (criteria_version = 8) ------------------
-- Weights sum to 100 per category; exactly 1 required criterion per category.
-- Localized labels (VI / EN / CS) live in DOS/Rate i18n:
--   hosting-providers:
--     uptime_reliability -> 'Độ ổn định & Uptime / SLA' / 'Uptime & SLA Reliability' / 'Dostupnost a SLA' (required)
--     performance        -> 'Hiệu năng hạ tầng & tốc độ' / 'Infrastructure Performance' / 'Výkon infrastruktury'
--     support_quality    -> 'Hỗ trợ kỹ thuật 24/7' / '24/7 Technical Support' / 'Technická podpora 24/7'
--     pricing_value      -> 'Giá cả & minh bạch gia hạn' / 'Pricing & Renewal Value' / 'Cena a transparentnost'
--     security_features  -> 'Bảo mật, backup & quản trị' / 'Security, Backup & Control' / 'Bezpečnost a zálohy'
--   telecom-providers:
--     network_speed           -> 'Tốc độ & độ ổn định đường truyền' / 'Speed & Network Stability' / 'Rychlost a stabilita sítě' (required)
--     coverage_infrastructure -> 'Vùng phủ sóng & hạ tầng' / 'Coverage & Infrastructure' / 'Pokrytí a infrastruktura'
--     customer_service        -> 'Lắp đặt, bảo trì & CSKH' / 'Installation & Support' / 'Instalace a zákaznická podpora'
--     pricing_transparency    -> 'Giá cước & minh bạch hợp đồng' / 'Pricing & Contract Transparency' / 'Cena a srozumitelnost smluv'
--     equipment_ecosystem     -> 'Thiết bị & hệ sinh thái đi kèm' / 'Equipment & Ecosystem' / 'Zařízení a ekosystém'

DELETE FROM rate.rating_criteria
WHERE criteria_version = 8
  AND category_slug = 'hosting-providers'
  AND key NOT IN (
    'uptime_reliability',
    'performance',
    'support_quality',
    'pricing_value',
    'security_features'
  );

DELETE FROM rate.rating_criteria
WHERE criteria_version = 8
  AND category_slug = 'telecom-providers'
  AND key NOT IN (
    'network_speed',
    'coverage_infrastructure',
    'customer_service',
    'pricing_transparency',
    'equipment_ecosystem'
  );

INSERT INTO rate.rating_criteria (criteria_version, category_slug, key, weight, position, required)
VALUES
  -- hosting-providers (sum = 100, required = 1)
  (8, 'hosting-providers', 'uptime_reliability', 30, 0, true),
  (8, 'hosting-providers', 'performance', 25, 1, false),
  (8, 'hosting-providers', 'support_quality', 20, 2, false),
  (8, 'hosting-providers', 'pricing_value', 15, 3, false),
  (8, 'hosting-providers', 'security_features', 10, 4, false),
  -- telecom-providers (sum = 100, required = 1)
  (8, 'telecom-providers', 'network_speed', 30, 0, true),
  (8, 'telecom-providers', 'coverage_infrastructure', 25, 1, false),
  (8, 'telecom-providers', 'customer_service', 20, 2, false),
  (8, 'telecom-providers', 'pricing_transparency', 15, 3, false),
  (8, 'telecom-providers', 'equipment_ecosystem', 10, 4, false)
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
  v_cat text;
  v_expected_req text;
  v_count integer;
  v_sum integer;
  v_req_count integer;
  v_req_key text;
BEGIN
  FOR v_cat, v_expected_req IN
    VALUES
      ('hosting-providers', 'uptime_reliability'),
      ('telecom-providers', 'network_speed')
  LOOP
    SELECT
      pg_catalog.count(*)::integer,
      COALESCE(pg_catalog.sum(rc.weight), 0)::integer,
      pg_catalog.count(*) FILTER (WHERE rc.required)::integer,
      pg_catalog.min(rc.key) FILTER (WHERE rc.required)
    INTO v_count, v_sum, v_req_count, v_req_key
    FROM rate.rating_criteria rc
    WHERE rc.criteria_version = 8
      AND rc.category_slug = v_cat;

    IF v_count <> 5 OR v_sum <> 100 OR v_req_count <> 1 OR v_req_key IS DISTINCT FROM v_expected_req THEN
      RAISE EXCEPTION 'rate.rating_criteria v8 % invariant failed: count=%, sum=%, req_count=%, req_key=%',
        v_cat, v_count, v_sum, v_req_count, v_req_key;
    END IF;
  END LOOP;
END
$verify_rating_criteria$;

-- 4. Upsert `provided_by` relation type + enforce relation category boundaries -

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
  'provided_by',
  'Nhà cung cấp dịch vụ',
  'Service Provider',
  'Gói dịch vụ đang cung cấp',
  'Services Provided',
  ARRAY['vps-hosting', 'internet-telecom'],
  ARRAY['hosting-providers', 'telecom-providers'],
  true,
  7
)
ON CONFLICT (code) DO UPDATE
SET forward_label_vi = EXCLUDED.forward_label_vi,
    forward_label_en = EXCLUDED.forward_label_en,
    reverse_label_vi = EXCLUDED.reverse_label_vi,
    reverse_label_en = EXCLUDED.reverse_label_en,
    allowed_source_categories = EXCLUDED.allowed_source_categories,
    allowed_target_categories = EXCLUDED.allowed_target_categories,
    is_clickable_field = EXCLUDED.is_clickable_field,
    display_order = EXCLUDED.display_order
WHERE (
  rate.relation_types.forward_label_vi,
  rate.relation_types.forward_label_en,
  rate.relation_types.reverse_label_vi,
  rate.relation_types.reverse_label_en,
  rate.relation_types.allowed_source_categories,
  rate.relation_types.allowed_target_categories,
  rate.relation_types.is_clickable_field,
  rate.relation_types.display_order
) IS DISTINCT FROM (
  EXCLUDED.forward_label_vi,
  EXCLUDED.forward_label_en,
  EXCLUDED.reverse_label_vi,
  EXCLUDED.reverse_label_en,
  EXCLUDED.allowed_source_categories,
  EXCLUDED.allowed_target_categories,
  EXCLUDED.is_clickable_field,
  EXCLUDED.display_order
);

DO $verify_relation_types$
DECLARE
  v_sources text[];
  v_targets text[];
  v_order smallint;
BEGIN
  SELECT rt.allowed_source_categories, rt.allowed_target_categories, rt.display_order
  INTO v_sources, v_targets, v_order
  FROM rate.relation_types rt
  WHERE rt.code = 'provided_by';

  IF NOT FOUND
     OR v_sources IS DISTINCT FROM ARRAY['vps-hosting', 'internet-telecom']
     OR v_targets IS DISTINCT FROM ARRAY['hosting-providers', 'telecom-providers']
     OR v_order IS DISTINCT FROM 7 THEN
    RAISE EXCEPTION 'rate.relation_types provided_by mismatch: sources=%, targets=%, display_order=%',
      v_sources, v_targets, v_order;
  END IF;
END
$verify_relation_types$;

CREATE OR REPLACE FUNCTION rate.enforce_item_relation_categories()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_allowed_sources text[];
  v_allowed_targets text[];
  v_source_slug text;
  v_target_slug text;
BEGIN
  SELECT rt.allowed_source_categories, rt.allowed_target_categories
  INTO v_allowed_sources, v_allowed_targets
  FROM rate.relation_types rt
  WHERE rt.code = NEW.relation_type;

  -- Unknown relation_type is left to the foreign key constraint.
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF COALESCE(pg_catalog.cardinality(v_allowed_sources), 0) > 0 THEN
    SELECT c.slug
    INTO v_source_slug
    FROM rate.items i
    LEFT JOIN rate.categories c ON c.id = i.category_id
    WHERE i.id = NEW.source_item_id;

    IF FOUND AND (v_source_slug IS NULL OR NOT (v_source_slug = ANY (v_allowed_sources))) THEN
      RAISE EXCEPTION 'rate.item_relations source category "%" is not allowed for relation_type "%"',
        COALESCE(v_source_slug, '<null>'), NEW.relation_type
        USING ERRCODE = '23514', DETAIL = 'source_item_id';
    END IF;
  END IF;

  IF COALESCE(pg_catalog.cardinality(v_allowed_targets), 0) > 0 THEN
    SELECT c.slug
    INTO v_target_slug
    FROM rate.items i
    LEFT JOIN rate.categories c ON c.id = i.category_id
    WHERE i.id = NEW.target_item_id;

    IF FOUND AND (v_target_slug IS NULL OR NOT (v_target_slug = ANY (v_allowed_targets))) THEN
      RAISE EXCEPTION 'rate.item_relations target category "%" is not allowed for relation_type "%"',
        COALESCE(v_target_slug, '<null>'), NEW.relation_type
        USING ERRCODE = '23514', DETAIL = 'target_item_id';
    END IF;
  END IF;

  RETURN NEW;
END $$;

COMMENT ON FUNCTION rate.enforce_item_relation_categories() IS
  'Trigger guard enforcing rate.relation_types.allowed_source_categories and allowed_target_categories on rate.item_relations writes.';

DROP TRIGGER IF EXISTS trg_item_relations_enforce_categories ON rate.item_relations;
CREATE TRIGGER trg_item_relations_enforce_categories
  BEFORE INSERT OR UPDATE OF source_item_id, target_item_id, relation_type ON rate.item_relations
  FOR EACH ROW
  EXECUTE FUNCTION rate.enforce_item_relation_categories();

-- 5. Anti-oracle published-only provider-type facet & filter RPCs -------------

CREATE OR REPLACE FUNCTION rate.published_provider_types_by_category(
  p_category_slug text,
  p_field_key text,
  p_allowlist text[]
)
RETURNS TABLE(item_id uuid, provider_type text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cat_id uuid;
BEGIN
  IF p_category_slug IS NULL
     OR p_field_key IS NULL
     OR COALESCE(pg_catalog.cardinality(p_allowlist), 0) = 0 THEN
    RETURN;
  END IF;

  SELECT c.id INTO v_cat_id
  FROM rate.categories c
  WHERE c.slug = p_category_slug;

  IF v_cat_id IS NULL THEN
    RETURN;
  END IF;

  -- Canonical location is i.specifications->'custom_fields'->>p_field_key;
  -- fall back to the preferred published variant only when item specifications
  -- do not carry a non-empty string value, while requiring at least one
  -- published master_products row (search_items_v1 parity).
  RETURN QUERY
  WITH candidate_items AS (
    SELECT
      i.id AS matched_item_id,
      COALESCE(
        CASE
          WHEN pg_catalog.jsonb_typeof(i.specifications->'custom_fields'->p_field_key) = 'string'
            THEN NULLIF(pg_catalog.lower(pg_catalog.btrim(i.specifications->'custom_fields'->>p_field_key)), '')
          ELSE NULL
        END,
        (
          SELECT NULLIF(pg_catalog.lower(pg_catalog.btrim(mp.specifications->'custom_fields'->>p_field_key)), '')
          FROM rate.master_products mp
          WHERE mp.item_id = i.id
            AND mp.status = 'published'
            AND pg_catalog.jsonb_typeof(mp.specifications->'custom_fields'->p_field_key) = 'string'
            AND NULLIF(pg_catalog.lower(pg_catalog.btrim(mp.specifications->'custom_fields'->>p_field_key)), '') IS NOT NULL
          ORDER BY (mp.id = i.default_variant_id) DESC NULLS LAST, mp.created_at ASC, mp.id ASC
          LIMIT 1
        )
      ) AS resolved_type
    FROM rate.items i
    WHERE i.category_id = v_cat_id
      AND i.status = 'published'
      AND EXISTS (
        SELECT 1
        FROM rate.master_products mp_pub
        WHERE mp_pub.item_id = i.id
          AND mp_pub.status = 'published'
      )
  )
  SELECT ci.matched_item_id, ci.resolved_type
  FROM candidate_items ci
  WHERE ci.resolved_type = ANY (p_allowlist);
END $$;

COMMENT ON FUNCTION rate.published_provider_types_by_category(text, text, text[]) IS
  'Internal helper resolving allowlisted provider types for published organization items with at least one published master_product.';

CREATE OR REPLACE FUNCTION rate.get_hosting_provider_type_facets()
RETURNS TABLE(provider_type text, item_count bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN QUERY
  WITH grouped AS (
    SELECT
      pt.provider_type AS facet_type,
      pg_catalog.count(DISTINCT pt.item_id)::bigint AS facet_count
    FROM rate.published_provider_types_by_category(
      'hosting-providers',
      'hosting_provider_type',
      ARRAY['vn_hosting_vps', 'vn_enterprise_cloud', 'global_cloud']
    ) pt
    GROUP BY pt.provider_type
  )
  SELECT g.facet_type, g.facet_count
  FROM grouped g
  ORDER BY g.facet_count DESC, g.facet_type ASC;
END $$;

COMMENT ON FUNCTION rate.get_hosting_provider_type_facets() IS
  'Returns distinct hosting_provider_type facets (provider_type, item_count) for published hosting-providers items with at least one published master_product across the canonical allowlist (vn_hosting_vps, vn_enterprise_cloud, global_cloud).';

CREATE OR REPLACE FUNCTION rate.get_hosting_provider_item_ids_by_type(
  p_provider_type text
)
RETURNS TABLE(item_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_provider_type text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_provider_type, ''))), '');
  v_allowlist text[] := ARRAY['vn_hosting_vps', 'vn_enterprise_cloud', 'global_cloud'];
BEGIN
  -- Strict allowlist + anti-oracle: invalid, blank, or unmatched inputs
  -- return 0 rows identically to missing/unpublished items.
  IF v_provider_type IS NULL
     OR NOT (v_provider_type = ANY (v_allowlist)) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT pt.item_id
  FROM rate.published_provider_types_by_category(
    'hosting-providers',
    'hosting_provider_type',
    v_allowlist
  ) pt
  WHERE pt.provider_type = v_provider_type
  ORDER BY pt.item_id ASC;
END $$;

COMMENT ON FUNCTION rate.get_hosting_provider_item_ids_by_type(text) IS
  'Returns sorted distinct published hosting-providers item IDs (with at least one published master_product) matching p_provider_type within the strict allowlist (vn_hosting_vps, vn_enterprise_cloud, global_cloud).';

CREATE OR REPLACE FUNCTION rate.get_telecom_provider_type_facets()
RETURNS TABLE(provider_type text, item_count bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN QUERY
  WITH grouped AS (
    SELECT
      pt.provider_type AS facet_type,
      pg_catalog.count(DISTINCT pt.item_id)::bigint AS facet_count
    FROM rate.published_provider_types_by_category(
      'telecom-providers',
      'telecom_provider_type',
      ARRAY['full_service_carrier', 'fixed_isp', 'mobile_mvno']
    ) pt
    GROUP BY pt.provider_type
  )
  SELECT g.facet_type, g.facet_count
  FROM grouped g
  ORDER BY g.facet_count DESC, g.facet_type ASC;
END $$;

COMMENT ON FUNCTION rate.get_telecom_provider_type_facets() IS
  'Returns distinct telecom_provider_type facets (provider_type, item_count) for published telecom-providers items with at least one published master_product across the canonical allowlist (full_service_carrier, fixed_isp, mobile_mvno).';

CREATE OR REPLACE FUNCTION rate.get_telecom_provider_item_ids_by_type(
  p_provider_type text
)
RETURNS TABLE(item_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_provider_type text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_provider_type, ''))), '');
  v_allowlist text[] := ARRAY['full_service_carrier', 'fixed_isp', 'mobile_mvno'];
BEGIN
  -- Strict allowlist + anti-oracle: invalid, blank, or unmatched inputs
  -- return 0 rows identically to missing/unpublished items.
  IF v_provider_type IS NULL
     OR NOT (v_provider_type = ANY (v_allowlist)) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT pt.item_id
  FROM rate.published_provider_types_by_category(
    'telecom-providers',
    'telecom_provider_type',
    v_allowlist
  ) pt
  WHERE pt.provider_type = v_provider_type
  ORDER BY pt.item_id ASC;
END $$;

COMMENT ON FUNCTION rate.get_telecom_provider_item_ids_by_type(text) IS
  'Returns sorted distinct published telecom-providers item IDs (with at least one published master_product) matching p_provider_type within the strict allowlist (full_service_carrier, fixed_isp, mobile_mvno).';

-- 6. Least-privilege function grants & zero-authenticator ACL guard -----------

REVOKE ALL ON FUNCTION rate.is_sizeless_category_slug(text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.enforce_item_relation_categories()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.published_provider_types_by_category(text, text, text[])
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_hosting_provider_type_facets()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_hosting_provider_item_ids_by_type(text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_telecom_provider_type_facets()
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;
REVOKE ALL ON FUNCTION rate.get_telecom_provider_item_ids_by_type(text)
  FROM PUBLIC, anon, authenticated, authenticator, rate_worker, service_role;

GRANT EXECUTE ON FUNCTION rate.is_sizeless_category_slug(text)
  TO service_role;
GRANT EXECUTE ON FUNCTION rate.get_hosting_provider_type_facets()
  TO anon, authenticated, service_role, rate_worker;
GRANT EXECUTE ON FUNCTION rate.get_hosting_provider_item_ids_by_type(text)
  TO anon, authenticated, service_role, rate_worker;
GRANT EXECUTE ON FUNCTION rate.get_telecom_provider_type_facets()
  TO anon, authenticated, service_role, rate_worker;
GRANT EXECUTE ON FUNCTION rate.get_telecom_provider_item_ids_by_type(text)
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
    'rate.enforce_item_relation_categories()',
    'rate.published_provider_types_by_category(text, text, text[])',
    'rate.get_hosting_provider_type_facets()',
    'rate.get_hosting_provider_item_ids_by_type(text)',
    'rate.get_telecom_provider_type_facets()',
    'rate.get_telecom_provider_item_ids_by_type(text)'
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
